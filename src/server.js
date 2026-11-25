'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

const PORT = Number(process.env.PORT || 3000);
const TEMP = process.env.TEMP_DIR || path.join(os.tmpdir(), 'flux-media');
const MAX_MB = Math.max(5, Number(process.env.MAX_DOWNLOAD_MB || 180));
const TIMEOUT_MS = Math.max(30, Number(process.env.DOWNLOAD_TIMEOUT_SEC || 240)) * 1000;
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_DOWNLOADS || 2));
fs.mkdirSync(TEMP, { recursive: true });
let active = 0;

const keys = [
  process.env.FLUX_API_KEY && { name: 'flux', value: process.env.FLUX_API_KEY },
  process.env.WHATSAPP_API_KEY && { name: 'whatsapp', value: process.env.WHATSAPP_API_KEY }
].filter(Boolean);

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function auth(req, res, next) {
  const supplied = req.get('x-api-key') || '';
  const match = keys.find(k => safeEqual(supplied, k.value));
  if (!keys.length) return res.status(503).json({ error: 'API keys are not configured' });
  if (!match) return res.status(401).json({ error: 'Invalid API key' });
  req.clientName = match.name;
  next();
}
function parseAllowedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('Invalid URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only HTTP(S) URLs are supported');
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const allowed = [
    'youtube.com','m.youtube.com','music.youtube.com','youtu.be',
    'instagram.com','instagr.am','facebook.com','fb.watch',
    'tiktok.com','vm.tiktok.com','x.com','twitter.com',
    'reddit.com','redd.it','vimeo.com','soundcloud.com'
  ];
  if (!allowed.some(d => host === d || host.endsWith('.' + d))) throw new Error('Unsupported platform domain');
  return u.toString();
}
function platformFor(url) {
  const h = new URL(url).hostname.toLowerCase();
  if (/(^|\.)((youtube\.com)|(youtu\.be))$/.test(h)) return 'youtube';
  if (/(^|\.)((instagram\.com)|(instagr\.am))$/.test(h)) return 'instagram';
  return 'other';
}
function isYouTubeShort(url) {
  return new URL(url).pathname.toLowerCase().startsWith('/shorts/');
}
function cookieFile(platform) {
  const b64 = platform === 'instagram' ? process.env.IG_COOKIES_B64 :
    platform === 'youtube' ? process.env.YT_COOKIES_B64 : '';
  if (!b64) return null;
  const dest = path.join(TEMP, `${platform}-${process.pid}-${crypto.randomUUID()}.cookies.txt`);
  fs.writeFileSync(dest, Buffer.from(b64, 'base64'), { mode: 0o600 });
  return dest;
}
function runCommand(command, args, timeoutMs, maxOutput = 2_000_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('Process timed out'));
    }, timeoutMs);

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(value);
    }
    child.stdout.on('data', d => {
      if (stdout.length < maxOutput) stdout += d.toString();
    });
    child.stderr.on('data', d => {
      if (stderr.length < 20000) stderr += d.toString();
    });
    child.on('error', e => finish(e));
    child.on('close', code => {
      if (code === 0) return finish(null, { stdout, stderr });
      const message = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' ');
      finish(new Error((message || `${command} exited ${code}`).slice(0, 500)));
    });
  });
}
function runYtDlp(args, timeoutMs) {
  return runCommand('yt-dlp', args, timeoutMs);
}
function runGalleryDl(args, timeoutMs) {
  return runCommand('gallery-dl', args, timeoutMs, 1_000_000);
}
function commonArgs(url, platform, cookies) {
  const args = ['--no-warnings', '--no-playlist', '--no-part', '--restrict-filenames',
    '--socket-timeout', '20', '--retries', '2', '--fragment-retries', '2'];
  if (cookies) args.push('--cookies', cookies);
  // Do not force a YouTube player_client. Let the current yt-dlp defaults select
  // supported clients; Node 22 and yt-dlp-ejs are installed in the image.
  if (platform === 'youtube') args.push('--js-runtimes', 'node');
  args.push(url);
  return args;
}
function safeFilename(s, fallback) {
  return (String(s || fallback).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_').slice(0, 100) || fallback);
}
async function withSlot(fn) {
  if (active >= MAX_CONCURRENT) throw Object.assign(new Error('Server is busy; retry shortly'), { status: 429 });
  active++;
  try { return await fn(); } finally { active--; }
}
function classifyMediaUrl(raw) {
  try {
    const pathname = new URL(raw).pathname.toLowerCase();
    if (/\.(mp4|m4v|mov|webm|mkv)(?:$)/.test(pathname)) return 'video';
    if (/\.(jpg|jpeg|png|webp|gif|avif|heic)(?:$)/.test(pathname)) return 'photo';
  } catch {}
  return 'photo';
}
async function extractInstagram(url, cookies) {
  // Print each media item's extension together with its direct URL. This avoids
  // guessing media type from Instagram CDN URLs, which are often extensionless.
  const args = ['--no-input', '--quiet', '--print', '{extension}\t{url}'];
  if (cookies) args.push('--cookies', cookies);
  args.push(url);
  const { stdout } = await runGalleryDl(args, Math.min(TIMEOUT_MS, 120000));
  const rows = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!rows.length) throw new Error('Instagram returned no downloadable media');

  const photos = [];
  const videos = [];
  for (const row of rows) {
    const tab = row.indexOf('\t');
    const ext = (tab >= 0 ? row.slice(0, tab) : '').toLowerCase().replace(/^\./, '');
    const mediaUrl = (tab >= 0 ? row.slice(tab + 1) : row).trim();
    if (!/^https?:\/\//i.test(mediaUrl)) continue;

    const kind = ['mp4','m4v','mov','webm','mkv'].includes(ext) ? 'video' :
      ['jpg','jpeg','png','webp','gif','avif','heic'].includes(ext) ? 'photo' :
      classifyMediaUrl(mediaUrl);
    const list = kind === 'video' ? videos : photos;
    list.push({ index: list.length + 1, url: mediaUrl, ext: ext || null });
  }
  if (!photos.length && !videos.length) throw new Error('Instagram returned no recognized media URLs');

  const parsed = new URL(url);
  const shortcodeMatch = parsed.pathname.match(/\/(?:p|reel|tv)\/([^/]+)/i);
  return {
    id: shortcodeMatch ? shortcodeMatch[1] : null,
    title: null, uploader: null, duration: null,
    webpage_url: url, thumbnail: photos[0]?.url || null, ext: null,
    platform: 'instagram', extractor: 'gallery-dl',
    media_type: photos.length && videos.length ? 'mixed' : videos.length ? 'video' : 'photo',
    photo_count: photos.length, video_count: videos.length, photos, videos
  };
}

app.get('/api/v1/health', (_req, res) => res.json({
  ok: true, service: 'flux-media-api', version: '1.2.1',
  ytDlp: 'managed by container', galleryDl: 'managed by container',
  activeDownloads: active, maxConcurrent: MAX_CONCURRENT,
  configuredKeys: keys.map(k => k.name), uptimeSeconds: Math.floor(process.uptime())
}));

app.get('/api/v1/capabilities', auth, (_req, res) => res.json({
  platforms: ['youtube','instagram','tiktok','x','reddit','vimeo','soundcloud'],
  operations: ['extract','download'],
  youtube: ['mp3','video','shorts'],
  instagram: ['photos-album-metadata','separate-videos'],
  formats: ['mp4','mp3','jpg','jpeg','png','webp'],
  note: 'Availability depends on platform access, extractor support, valid sessions and content permissions.'
}));

async function extractHandler(req, res) {
  let cookies;
  try {
    const url = parseAllowedUrl(req.query.url);
    const platform = platformFor(url);
    await withSlot(async () => {
      cookies = cookieFile(platform);
      if (platform === 'instagram') {
        return res.json(await extractInstagram(url, cookies));
      }

      const args = ['--dump-single-json', '--skip-download', ...commonArgs(url, platform, cookies)];
      const { stdout } = await runYtDlp(args, Math.min(TIMEOUT_MS, 120000));
      let info;
      try { info = JSON.parse(stdout.trim().split('\n').pop()); }
      catch { throw new Error('Extractor returned invalid metadata'); }

      const short = platform === 'youtube' && isYouTubeShort(url);
      res.json({
        id: info.id || null, title: info.title || null,
        uploader: info.uploader || info.channel || null,
        duration: info.duration || null, webpage_url: info.webpage_url || url,
        thumbnail: info.thumbnail || null, ext: info.ext || null,
        platform, media_type: short ? 'short' : (platform === 'youtube' ? 'video' : null),
        extractor: info.extractor_key || info.extractor || null
      });
    });
  } catch (e) {
    if (!res.headersSent) res.status(e.status || 422).json({ error: e.message });
  } finally {
    if (cookies) fs.rmSync(cookies, { force: true });
  }
}
app.get('/api/v1/extract', auth, extractHandler);
app.get('/api/youtube/extract', auth, extractHandler);

async function downloadHandler(req, res) {
  let cookies, output;
  try {
    const url = parseAllowedUrl(req.query.url || req.body?.url);
    const platform = platformFor(url);
    let type = String(req.query.type || req.body?.type || 'video').toLowerCase();
    if (type === 'mp3') type = 'audio';
    if (!['video','audio'].includes(type)) {
      return res.status(400).json({ error: 'type must be video, audio or mp3' });
    }

    const quality = String(req.query.quality || req.body?.quality || '1080').replace(/[^0-9]/g, '').slice(0,4) || '1080';
    await withSlot(async () => {
      cookies = cookieFile(platform);
      const id = crypto.randomUUID();
      const template = path.join(TEMP, `${id}.%(ext)s`);
      const args = ['--no-warnings','--no-playlist','--no-part','--restrict-filenames',
        '--socket-timeout','20','--retries','2','--fragment-retries','2',
        '-o', template, '--max-filesize', `${MAX_MB}M`];
      if (cookies) args.push('--cookies', cookies);
      if (platform === 'youtube') args.push('--js-runtimes','node');

      if (type === 'audio') {
        args.push('-f', 'bestaudio/best', '-x', '--audio-format','mp3','--audio-quality','192K');
      } else {
        // quality is retained for API compatibility; choose best available up to requested height.
        args.push('-f', 'bv*+ba/b', '--merge-output-format','mp4');
      }
      args.push(url);
      await runYtDlp(args, TIMEOUT_MS);

      const candidates = fs.readdirSync(TEMP).filter(n => n.startsWith(id + '.'));
      if (!candidates.length) throw new Error('Extractor completed without an output file');
      output = path.join(TEMP, candidates[0]);
      const stat = fs.statSync(output);
      if (!stat.size || stat.size > MAX_MB * 1048576) throw new Error('Output is empty or exceeds configured size limit');

      const ext = path.extname(output).slice(1) || (type === 'audio' ? 'mp3' : 'mp4');
      res.setHeader('Content-Type', type === 'audio' ? 'audio/mpeg' : (ext === 'mp4' ? 'video/mp4' : 'application/octet-stream'));
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(path.basename(output), 'media.'+ext)}"`);
      res.setHeader('X-Flux-Platform', platform);
      res.setHeader('X-Flux-Format', ext);
      res.setHeader('X-Flux-Media-Type', platform === 'youtube' && isYouTubeShort(url) ? 'short' : type);

      const stream = fs.createReadStream(output);
      stream.on('error', e => {
        if (!res.headersSent) res.status(500).json({ error: 'File read failed' });
        else res.destroy(e);
      });
      stream.pipe(res);
      stream.on('close', () => { if (output) fs.rmSync(output, { force: true }); });
    });
  } catch (e) {
    if (!res.headersSent) res.status(e.status || 422).json({ error: e.message });
  } finally {
    if (cookies) fs.rmSync(cookies, { force: true });
    if (output && !res.headersSent) fs.rmSync(output, { force: true });
  }
}

app.get('/api/youtube/download', auth, downloadHandler);
app.get('/api/v1/download', auth, downloadHandler);
app.post('/api/v1/download', auth, downloadHandler);
app.get('/api/instagram/download', auth, downloadHandler);

app.use((err, _req, res, _next) => {
  console.error('[api] request error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, '0.0.0.0', () => console.log(`[boot] Flux Media API listening on ${PORT}`));
