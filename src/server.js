'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Transform, Readable } = require('stream');
const { pipeline } = require('stream/promises');
const search = require('./search');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

const PORT = Number(process.env.PORT || 3000);
const TEMP = process.env.TEMP_DIR || path.join(os.tmpdir(), 'flux-media');
const MAX_MB = Math.max(5, Number(process.env.MAX_DOWNLOAD_MB || 1024));
const TIMEOUT_MS = Math.max(30, Number(process.env.DOWNLOAD_TIMEOUT_SEC || 240)) * 1000;
const COBALT_TIMEOUT_MS = Math.max(30, Number(process.env.COBALT_TIMEOUT_SEC || 180)) * 1000;
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_DOWNLOADS || 2));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Cobalt instances, tried in order: yours (COBALT_URL, comma separated allowed) and then the public
// backup ones (COBALT_FALLBACK_URLS; set it to "off" to disable). COBALT_API_KEY is only sent to yours.
function urlList(value) {
  return String(value || '')
    .split(',')
    .map(v => v.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, ''))
    .filter(v => /^https:\/\//i.test(v));
}

function cobaltInstances() {
  const mine = urlList(process.env.COBALT_URL);
  const backup = urlList(process.env.COBALT_FALLBACK_URLS ?? 'https://cobaltapi.cjs.nz')
    .filter(u => !mine.includes(u));

  return [
    ...mine.map(base => ({ base, key: process.env.COBALT_API_KEY || '' })),
    ...backup.map(base => ({ base, key: '' }))
  ];
}

fs.mkdirSync(TEMP, { recursive: true });
let active = 0;

const keys = [
  process.env.FLUX_API_KEY && { name: 'flux', value: process.env.FLUX_API_KEY },
  process.env.WHATSAPP_API_KEY && { name: 'whatsapp', value: process.env.WHATSAPP_API_KEY },
  // Separate key for Binox's server: delete the variable to revoke it without touching the others.
  process.env.BINOX_API_KEY && { name: 'binox', value: process.env.BINOX_API_KEY }
].filter(Boolean);

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function auth(req, res, next) {
  const supplied = req.get('x-api-key') || '';
  const match = keys.find(k => safeEqual(supplied, k.value));

  if (!keys.length) {
    return res.status(503).json({ error: 'API keys are not configured' });
  }
  if (!match) {
    return res.status(401).json({ error: 'Invalid API key' });
  }

  req.clientName = match.name;
  // Tope de peticiones por cliente y minuto (API_RATE_PER_MIN, 240 por defecto; 0 = sin tope): protege al servidor de avalanchas.
  const cap = process.env.API_RATE_PER_MIN === undefined ? 240 : Number(process.env.API_RATE_PER_MIN);
  if (cap > 0) {
    const now = Date.now();
    const b = (auth.buckets ||= new Map()).get(match.name) || { t: now, n: 0 };
    if (now - b.t >= 60_000) { b.t = now; b.n = 0; }
    b.n++; auth.buckets.set(match.name, b);
    if (b.n > cap) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((60_000 - (now - b.t)) / 1000))));
      return res.status(429).json({ ok: false, error: 'Too many requests, slow down' });
    }
  }
  next();
}

function parseAllowedUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid URL');
  }

  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('Only HTTP(S) URLs are supported');
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const allowed = [
    'youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be',
    'instagram.com', 'instagr.am', 'facebook.com', 'fb.watch',
    'tiktok.com', 'vm.tiktok.com', 'x.com', 'twitter.com',
    'reddit.com', 'redd.it', 'vimeo.com', 'soundcloud.com'
  ];

  if (!allowed.some(d => host === d || host.endsWith('.' + d))) {
    // Cualquier otra página (videos que se ven en Chrome). GENERIC_DOWNLOADS=off la limita a la lista de arriba.
    // La comprobación de que la dirección sea pública (sin redes internas) es assertPublicUrl, en cada petición.
    if (/^(off|false|0)$/i.test(String(process.env.GENERIC_DOWNLOADS || ''))) throw new Error('Unsupported platform domain');
  }

  return u.toString();
}

function platformFor(url) {
  const h = new URL(url).hostname.toLowerCase();

  if (/(^|\.)((youtube\.com)|(youtu\.be))$/.test(h)) return 'youtube';
  if (/(^|\.)((instagram\.com)|(instagr\.am))$/.test(h)) return 'instagram';
  if (/(^|\.)tiktok\.com$/.test(h)) return 'tiktok';
  return 'other';
}

function isYouTubeShort(url) {
  return new URL(url).pathname.toLowerCase().startsWith('/shorts/');
}

function cookieFile(platform, url = '') {
  let isFb = false;
  try { isFb = platform === 'other' && /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/.test(new URL(url).hostname.toLowerCase()); } catch { /* sin URL */ }
  const name = platform === 'instagram' ? 'IG_COOKIES_B64' :
    platform === 'youtube' ? 'YT_COOKIES_B64' :
    isFb ? 'FB_COOKIES_B64' : '';

  if (!name) return null;

  let raw = process.env[name] || '';
  for (let i = 1; i <= 30 && process.env[`${name}_${i}`]; i++) {
    raw += process.env[`${name}_${i}`];
  }
  raw = raw.trim().replace(/^["']|["']$/g, '');
  if (!raw) return null;

  let content;
  try {
    if (raw.startsWith('# ') || raw.includes('\t')) {
      content = Buffer.from(raw.replace(/\\n/g, '\n'), 'utf8');
    } else {
      content = Buffer.from(raw.replace(/\s+/g, ''), 'base64');
      if (content[0] === 0x1f && content[1] === 0x8b) {
        content = require('zlib').gunzipSync(content);
      }
    }
    new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    console.warn(`[cookies] ${name} is not a readable cookies.txt; ignored`);
    return null;
  }

  const dest = path.join(
    TEMP,
    `${platform}-${process.pid}-${crypto.randomUUID()}.cookies.txt`
  );

  fs.writeFileSync(dest, content, { mode: 0o600 });
  return dest;
}

function proxyArgs(platform) {
  const prefix = platform === 'youtube' ? 'YT' : platform === 'instagram' ? 'IG' : '';
  const proxy = String(
    (prefix && process.env[`${prefix}_PROXY`]) || process.env.YTDLP_PROXY || ''
  ).trim();

  return proxy && !/^(off|false|0|none)$/i.test(proxy) ? ['--proxy', proxy] : [];
}

// Different ways of calling yt-dlp, best first. Expired or rejected cookies often break a request
// that works without them, so there is always an attempt without cookies.
function ytDlpAttempts(platform, cookies) {
  const ck = cookies ? ['--cookies', cookies] : [];

  if (platform === 'youtube') {
    return [
      { name: cookies ? 'cookies' : 'default', args: ck },
      ...(cookies ? [{
        name: 'cookies web_safari/mweb',
        args: [...ck, '--extractor-args', 'youtube:player_client=web_safari,mweb']
      }] : []),
      { name: 'tv/android_vr', args: ['--extractor-args', 'youtube:player_client=tv,android_vr'] }
    ];
  }

  const generic = platform === 'other'
    ? [{ name: 'impersonate', args: ['--extractor-args', 'generic:impersonate'] }, { name: 'impersonate chrome', args: ['--impersonate', 'chrome'] }]
    : []; // páginas con desafío anti-bot de Cloudflare (403): yt-dlp se hace pasar por Chrome (curl-cffi)

  return [
    { name: cookies ? 'cookies' : 'default', args: ck },
    ...(cookies ? [{ name: 'no cookies', args: [] }] : []),
    ...generic
  ];
}

function commonArgs(platform) {
  return [
    '--no-warnings',
    '--no-playlist',
    '--socket-timeout', '20',
    ...(platform === 'youtube' ? ['--js-runtimes', 'node'] : []),
    ...proxyArgs(platform)
  ];
}

function runCommand(command, args, timeoutMs, maxOutput = 2_000_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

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

function safeFilename(s, fallback) {
  return (
    String(s || fallback)
      .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_')
      .slice(0, 100) || fallback
  );
}

async function withSlot(fn) {
  if (active >= MAX_CONCURRENT) {
    throw Object.assign(new Error('Server is busy; retry shortly'), { status: 429 });
  }

  active++;
  try {
    return await fn();
  } finally {
    active--;
  }
}

function classifyMediaUrl(raw) {
  try {
    const pathname = new URL(raw).pathname.toLowerCase();
    if (/\.(mp4|m4v|mov|webm|mkv)$/.test(pathname)) return 'video';
    if (/\.(jpg|jpeg|png|webp|gif|avif|heic)$/.test(pathname)) return 'photo';
  } catch {}
  return 'photo';
}

const VIDEO_EXTS = ['mp4', 'm4v', 'mov', 'webm', 'mkv'];
const PHOTO_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic'];

// Post data that gallery-dl returns with each file (author, likes, caption…). Missing values stay out.
function instagramMeta(entries) {
  const meta = {};
  const first = (...values) => values.find(v => v !== undefined && v !== null && v !== '');
  const count = v => (Number.isFinite(Number(v)) && v !== null && v !== '' && Number(v) >= 0 ? Number(v) : undefined);

  for (const data of entries) {
    if (!data || typeof data !== 'object') continue;
    const date = first(data.post_date, data.date);
    const time = date ? Date.parse(String(date).replace(' ', 'T') + (/Z|[+-]\d\d:?\d\d$/.test(String(date)) ? '' : 'Z')) : NaN;
    const found = {
      uploader: first(data.username),
      uploader_full_name: first(data.fullname),
      description: first(data.description),
      like_count: count(data.likes),
      comment_count: count(first(data.comment_count, data.comments_count)),
      view_count: count(first(data.view_count, data.play_count, data.video_view_count)),
      timestamp: Number.isFinite(time) ? Math.floor(time / 1000) : undefined
    };
    for (const [key, value] of Object.entries(found)) {
      if (meta[key] === undefined && value !== undefined) meta[key] = value;
    }
  }

  return meta;
}

function instagramResult(url, items, extractor, meta = {}) {
  const photos = [];
  const videos = [];

  for (const item of items) {
    const list = item.kind === 'video' ? videos : photos;
    const size = ['width', 'height', 'duration'].filter(k => item[k] > 0).map(k => [k, item[k]]);
    list.push({ index: list.length + 1, url: item.url, ext: item.ext || null, ...Object.fromEntries(size) });
  }

  if (!photos.length && !videos.length) {
    throw new Error('Instagram returned no recognized media URLs');
  }

  const parsed = new URL(url);
  const shortcodeMatch = parsed.pathname.match(/\/(?:p|reel|reels|tv)\/([^/]+)/i);

  return {
    id: shortcodeMatch ? shortcodeMatch[1] : null,
    title: null,
    uploader: null,
    duration: null,
    webpage_url: url,
    thumbnail: photos[0]?.url || items.find(i => i.thumbnail)?.thumbnail || null,
    ext: null,
    platform: 'instagram',
    extractor,
    ...meta,
    media_type: photos.length && videos.length ? 'mixed' : videos.length ? 'video' : 'photo',
    photo_count: photos.length,
    video_count: videos.length,
    photos,
    videos
  };
}

// `gallery-dl -j` prints [[type, url, metadata], …]; type 3 is a downloadable file.
// (`--print "{url}"` does not work: that field does not exist and prints "None".)
async function galleryDlItems(url, cookies) {
  const args = ['--no-input', '-j', ...proxyArgs('instagram')];
  if (cookies) args.push('--cookies', cookies);
  args.push(url);

  const { stdout } = await runGalleryDl(args, Math.min(TIMEOUT_MS, 60000));
  let messages;

  try {
    messages = JSON.parse(stdout);
  } catch {
    throw new Error('gallery-dl returned invalid data');
  }

  const items = [];
  const data = [];
  let failure = '';

  for (const message of Array.isArray(messages) ? messages : []) {
    if (message[0] === 2) data.push(message[1]);
    if (message[0] === 3) data.push(message[2]);

    if (message[0] === -1) {
      failure = String(message[1]?.message || message[1]?.error || '');
      continue;
    }

    if (message[0] !== 3) continue;

    const mediaUrl = String(message[1] || '').replace(/^ytdl:/, '');
    if (!/^https:\/\//i.test(mediaUrl)) continue;

    const ext = String(message[2]?.extension || '').toLowerCase();
    const kind = VIDEO_EXTS.includes(ext) ? 'video' :
      PHOTO_EXTS.includes(ext) ? 'photo' : classifyMediaUrl(mediaUrl);

    items.push({ url: mediaUrl, ext, kind });
  }

  if (!items.length) {
    throw new Error(failure.slice(0, 300) || 'Instagram returned no downloadable media');
  }

  items.meta = instagramMeta(data);
  return items;
}

// Public pages that sometimes expose the video without a login.
async function instagramEmbedItems(url) {
  const match = new URL(url).pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  if (!match) throw new Error('Not an Instagram post link');

  const id = match[1];
  // Embed pages escape the URL once or twice ("https:\\\/\\\/…").
  const decode = value => {
    let out = value;
    for (let i = 0; i < 3 && out.includes('\\'); i++) {
      try {
        out = JSON.parse(`"${out}"`);
      } catch {
        out = out.replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
      }
    }
    return out;
  };

  const patterns = [
    /"video_url":"([^"]+)"/g,
    /video_url\\":\\"(.*?)\\"/g,
    /<meta property="og:video(?::secure_url)?" content="([^"]+)"/g,
    /<video[^>]+src="([^"]+)"/g
  ];

  for (const page of [
    `https://www.instagram.com/p/${id}/embed/captioned/`,
    `https://www.instagram.com/reel/${id}/embed/`,
    `https://www.instagram.com/reel/${id}/`
  ]) {
    try {
      const response = await fetch(page, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) continue;

      const html = await response.text();
      const found = [];

      for (const pattern of patterns) {
        for (const m of html.matchAll(pattern)) found.push(decode(m[1].replace(/&amp;/g, '&')));
      }

      const items = [...new Set(found)]
        .filter(u => /^https:\/\/[^/]*(cdninstagram\.com|fbcdn\.net)\//i.test(u))
        .map(u => ({ url: u, ext: 'mp4', kind: 'video' }));

      if (items.length) return items;
    } catch {}
  }

  throw new Error('No video in the public Instagram page');
}

// yt-dlp reads public posts without any login (it needs curl-cffi to look like a browser).
// Photos come without "formats": their image is the largest thumbnail.
function isVideoNode(node) {
  return Number(node.duration) > 0 || node.is_video === true || /video/i.test(String(node.media_type || node.vcodec || ''))
    || /^(mp4|m4v|mov|webm)$/i.test(String(node.ext || '')) || /\.(mp4|m4v|mov|webm)(\?|$)/i.test(String(node.url || ''));
}

function ytDlpMediaList(info) {
  const nodes = Array.isArray(info?.entries) && info.entries.length ? info.entries : [info];
  const area = f => (f.height || 0) * (f.width || 1);
  const items = [];

  for (const node of nodes) {
    if (!node) continue;
    const formats = (node.formats || []).filter(f => /^https:\/\//i.test(f.url || '') && f.vcodec !== 'none');
    // Complete files first (DASH formats have no sound on their own).
    const whole = formats.filter(f => !/^dash/i.test(String(f.format_id)) && f.acodec !== 'none');
    const video = (whole.length ? whole : formats.filter(f => !/^dash/i.test(String(f.format_id))))
      .sort((a, b) => area(b) - area(a))[0];

    if (video) {
      items.push({
        url: video.url, ext: video.ext || 'mp4', kind: 'video',
        width: video.width, height: video.height, duration: node.duration,
        thumbnail: node.thumbnail || node.thumbnails?.at(-1)?.url
      });
    } else if (formats.length) {
      throw new Error('Video without a complete file');
    } else if (isVideoNode(node)) {
      // Sin sesión yt-dlp a veces no da el archivo de un video (reel, diapositiva animada, foto en movimiento) y solo trae su
      // miniatura: enviarla sería mandar la foto fija. Se falla para que lo intente el siguiente método.
      throw new Error('Video without formats (only its thumbnail)');
    } else {
      const image = (node.thumbnails || []).filter(t => /^https:\/\//i.test(t.url || ''))
        .sort((a, b) => area(b) - area(a))[0];
      const url = image?.url || node.thumbnail;
      if (url) items.push({ url, ext: 'jpg', kind: 'photo', width: image?.width, height: image?.height });
    }
  }

  return items;
}

// yt-dlp calls the account "channel" and the display name "uploader".
function ytDlpMeta(info) {
  const node = info?.channel ? info : info?.entries?.[0] || info || {};
  const meta = {
    uploader: node.channel,
    uploader_full_name: node.uploader,
    description: node.description,
    like_count: node.like_count,
    comment_count: node.comment_count,
    view_count: node.view_count,
    timestamp: node.timestamp
  };

  return Object.fromEntries(
    Object.entries(meta).filter(([, v]) => v !== undefined && v !== null && v !== '')
  );
}

async function ytDlpInstagramItems(url, cookies) {
  const args = [
    '-J', '--no-warnings', '--ignore-no-formats-error', '--socket-timeout', '15',
    ...proxyArgs('instagram'),
    ...(cookies ? ['--cookies', cookies] : []),
    url
  ];
  const { stdout } = await runCommand('yt-dlp', args, Math.min(TIMEOUT_MS, 35000), 8_000_000);
  const info = JSON.parse(stdout.trim().split('\n').pop());
  const items = ytDlpMediaList(info);

  if (!items.length) throw new Error('No media in the yt-dlp response');

  items.meta = ytDlpMeta(info);
  return items;
}

// Methods without a login go first: using the account from a server is what gets its session closed.
function instagramMethods(url, cookies) {
  return [
    ['flux-ig', () => require('./igFast').extract(url, cookies)],
    ['yt-dlp', () => ytDlpInstagramItems(url, null)],
    ['gallery-dl', () => galleryDlItems(url, null)],
    ...(cookies ? [
      ['gallery-dl-session', () => galleryDlItems(url, cookies)],
      ['yt-dlp-session', () => ytDlpInstagramItems(url, cookies)]
    ] : []),
    ['instagram-embed', () => instagramEmbedItems(url)]
  ];
}

// Caché de resultados (10 min) y "disyuntor": un método de sesión que dio 401 se salta 30 min (no pierde ~0,5 s por cada intento inútil).
const igCache = new Map();
const igBad = new Map();
const igKey = (url) => (String(url).match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i) || [])[1] || null;

async function extractInstagram(url, cookies, opts = {}) {
  const errors = [];
  const key = igKey(url);
  const hit = key && !opts.nocache && igCache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60_000) { console.log('[extract] instagram OK via caché'); return hit.r; }

  for (const [name, run] of instagramMethods(url, cookies)) {
    if ((igBad.get(name) || 0) > Date.now()) continue;
    const t0 = Date.now();
    try {
      const items = await run();
      console.log(`[extract] instagram OK via ${name} (${Date.now() - t0} ms)`);
      const r = instagramResult(url, items, name.replace(/-session$/, ''), items.meta);
      if (key) { igCache.set(key, { t: Date.now(), r }); if (igCache.size > 200) igCache.delete(igCache.keys().next().value); }
      return r;
    } catch (error) {
      if ((/-session$/.test(name) || name === 'flux-ig') && /401|login|unauthorized/i.test(error.message)) igBad.set(name, Date.now() + 30 * 60_000);
      errors.push(`${name}: ${error.message.slice(0, 220)}`);
    }
  }

  throw new Error(`Instagram extraction failed. ${errors.join(' | ')}`.slice(0, 900));
}

function removeJobFiles(id) {
  for (const name of fs.readdirSync(TEMP)) {
    if (name.startsWith(`${id}.`)) {
      fs.rmSync(path.join(TEMP, name), { force: true });
    }
  }
}

// Cobalt only accepts these exact values; anything else is rejected with "invalid_body".
const COBALT_QUALITIES = ['144', '240', '360', '480', '720', '1080', '1440', '2160', '4320'];

function cobaltQuality(value) {
  const wanted = Number(value) || 1080;
  const fit = COBALT_QUALITIES.filter(q => Number(q) <= wanted).pop();
  // Values such as "192" come from audio requests and say nothing about video.
  return wanted < 240 || !fit ? '1080' : fit;
}

async function cobaltRequest({ base, key }, payload, signal) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': UA
  };

  if (key) headers.Authorization = `Api-Key ${key}`;

  const response = await fetch(`${base}/`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(45000)])
  });

  const data = await response.json().catch(() => null);

  if (!data || data.status === 'error' || !response.ok) {
    throw new Error(data?.error?.code || `Cobalt API returned HTTP ${response.status}`);
  }

  return data;
}

async function cobaltItems(url) {
  const instances = cobaltInstances();
  if (!instances.length) throw new Error('Cobalt is not configured');

  const errors = [];

  for (const instance of instances) {
    try {
      const data = await cobaltRequest(instance, { url }, AbortSignal.timeout(45000));

      const items = data.status === 'picker'
        ? (data.picker || []).filter(p => p?.url).map(p => ({
          url: p.url,
          kind: p.type === 'video' || p.type === 'gif' ? 'video' : 'photo'
        }))
        : data.url
          ? [{
            url: data.url,
            kind: /\.(jpe?g|png|webp|heic)$/i.test(data.filename || '') ? 'photo' : 'video'
          }]
          : [];

      if (items.length) return items;
      throw new Error(`Unsupported Cobalt response: ${data.status}`);
    } catch (error) {
      errors.push(`${new URL(instance.base).host}: ${error.message}`);
    }
  }

  throw new Error(errors.join(' | '));
}

async function saveMedia(mediaUrl, output, signal, headers = {}, allowHttp = false) {
  const parsed = new URL(mediaUrl);
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error('Media URL is not HTTPS');
  }

  const response = await fetch(parsed, {
    redirect: 'follow',
    headers: { 'User-Agent': UA, ...headers },
    signal
  });

  if (!response.ok || !response.body) {
    throw new Error(`Media download returned HTTP ${response.status}`);
  }

  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('application/json')) {
    throw new Error('Media URL returned a page instead of a file');
  }

  const maxBytes = MAX_MB * 1048576;
  const contentLength = Number(response.headers.get('content-length') || 0);

  if (contentLength > maxBytes) {
    throw new Error('File exceeds configured size limit');
  }

  let received = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;

      if (received > maxBytes) {
        callback(new Error('File exceeds configured size limit'));
        return;
      }

      callback(null, chunk);
    }
  });

  try {
    await pipeline(
      Readable.fromWeb(response.body),
      limiter,
      fs.createWriteStream(output),
      { signal }
    );

    if (received < 1000) throw new Error('Downloaded file is empty');
  } catch (error) {
    fs.rmSync(output, { force: true });
    throw error;
  }
}

async function downloadWithCobalt(url, type, quality, id) {
  const instances = cobaltInstances();
  if (!instances.length) {
    throw new Error('Cobalt fallback is not configured');
  }

  const errors = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COBALT_TIMEOUT_MS);

  const payload = {
    url,
    downloadMode: type === 'audio' ? 'audio' : 'auto',
    videoQuality: cobaltQuality(quality),
    youtubeVideoCodec: 'h264',
    audioFormat: 'mp3',
    audioBitrate: '256'
  };

  try {
    for (const instance of instances) {
      const host = new URL(instance.base).host;

      try {
        const data = await cobaltRequest(instance, payload, controller.signal);
        let link = data.url;
        let name = data.filename;

        if (data.status === 'picker') {
          link = type === 'audio'
            ? data.audio
            : (data.picker || []).find(p => p.type === 'video' || p.type === 'gif')?.url;
          name = type === 'audio' ? data.audioFilename : '';
        }

        if (!link) {
          throw new Error(`Unsupported Cobalt response: ${data.status}`);
        }

        const fallbackName = type === 'audio' ? 'audio.mp3' : 'video.mp4';
        const filename = safeFilename(name, fallbackName);
        let ext = path.extname(filename).toLowerCase().replace(/^\./, '');
        const allowed = type === 'audio' ? ['mp3'] : VIDEO_EXTS;

        if (!allowed.includes(ext)) {
          if (type === 'video' && PHOTO_EXTS.includes(ext)) {
            throw new Error('The post has no video');
          }
          ext = type === 'audio' ? 'mp3' : 'mp4';
        }

        const output = path.join(TEMP, `${id}.${ext}`);
        await saveMedia(link, output, controller.signal);
        return output;
      } catch (error) {
        const detail = controller.signal.aborted ? 'timed out' : error.message;
        errors.push(`${host}: ${detail}`);
        if (controller.signal.aborted) break;
      }
    }

    throw new Error(`Cobalt fallback failed: ${errors.join(' | ')}`);
  } finally {
    clearTimeout(timer);
  }
}

// Downloads the first video of a list of Instagram media; converts it to MP3 when audio was asked.
async function downloadInstagramItems(items, type, id) {
  const video = items.find(i => i.kind === 'video');
  if (!video) throw new Error('The post has no video');

  const source = path.join(TEMP, `${id}.source.mp4`);
  const ref = { Referer: 'https://www.instagram.com/' };
  let merged = false;
  if (video.dash?.video && video.dash?.audio) {
    // Calidad original (DASH, hasta 1080p): video y audio por separado y se unen sin recodificar. Si algo falla, se usa el mp4 de 720p.
    const v = path.join(TEMP, `${id}.dashv.mp4`); const a = path.join(TEMP, `${id}.dasha.mp4`);
    try {
      await Promise.all([saveMedia(video.dash.video, v, AbortSignal.timeout(TIMEOUT_MS), ref), saveMedia(video.dash.audio, a, AbortSignal.timeout(TIMEOUT_MS), ref)]);
      await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', v, '-i', a, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', source], TIMEOUT_MS);
      merged = fs.existsSync(source) && fs.statSync(source).size > 10_000;
      console.log(`[instagram] DASH ${video.dash.width}x${video.dash.height} unido ${merged ? 'OK' : 'vacío'}`);
    } catch (e) { console.warn('[instagram] DASH falló, uso el mp4 progresivo:', String(e.message).slice(0, 160)); }
    finally { fs.rmSync(v, { force: true }); fs.rmSync(a, { force: true }); }
  }
  if (!merged) {
    await saveMedia(video.url, source, AbortSignal.timeout(TIMEOUT_MS), ref);
  }

  const output = path.join(TEMP, `${id}.${type === 'audio' ? 'mp3' : 'mp4'}`);

  if (type === 'audio') {
    await runCommand('ffmpeg', [
      '-y', '-v', 'error', '-i', source,
      '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', output
    ], TIMEOUT_MS);
    fs.rmSync(source, { force: true });
  } else {
    fs.renameSync(source, output);
  }

  return output;
}

function findOutput(id, type) {
  const files = fs.readdirSync(TEMP)
    .filter(name => name.startsWith(`${id}.`))
    .filter(name => !/\.(part|ytdl|temp|json)$/i.test(name) && !/\.f[\w-]+\.\w+$/i.test(name.slice(id.length)));

  const wanted = `${id}.${type === 'audio' ? 'mp3' : 'mp4'}`;
  const name = files.includes(wanted) ? wanted : type === 'audio' ? null : files[0];
  return name ? path.join(TEMP, name) : null;
}

// Original mode: choose the highest-quality streams exposed by the source, with no
// resolution/codec/bitrate cap and no re-encoding. maxMB is an explicit opt-in size compromise.
function videoFormatArgs(height, maxMB) {
  if (!maxMB) return ['-f', 'bv*+ba/b'];
  const sort = ['-S', `res:${height},fps:120,vcodec:h264,acodec:m4a`];

  const fits = mb => `[filesize<?${mb}M][filesize_approx<?${mb}M]`;
  const cap = Math.floor(maxMB * 0.88); // leaves room for the audio track
  const choices = [];

  if (height > 1080) {
    choices.push(`bv*[width>1080][height>1080][width<=?2560][height<=?2560]${fits(Math.floor(maxMB * 0.75))}+ba`);
  }

  choices.push(
    `bv*[aspect_ratio<1][width<=1080]${fits(cap)}+ba`,
    `bv*[aspect_ratio>=?1][height<=1080]${fits(cap)}+ba`,
    `b${fits(cap)}`,
    'bv*[aspect_ratio<1][width<=480]+ba',
    'bv*[height<=480]+ba',
    'wv*+ba/w'
  );

  return [...sort, '-f', choices.join('/')];
}

async function downloadWithYtDlp(url, platform, type, quality, id, cookies, maxMB, referer = '') {
  const template = path.join(TEMP, `${id}.%(ext)s`);
  const original = !/^\d+$/.test(String(quality || 'best'));
  const height = Number(quality) >= 144 && Number(quality) <= 4320 && Number(quality) !== 192
    ? Number(quality) : 1080;

  const base = [
    ...commonArgs(platform),
    '--no-part',
    '--restrict-filenames',
    '--retries', '2',
    '--fragment-retries', '2',
    '-o', template,
    '--max-filesize', `${MAX_MB}M`,
    ...(referer ? ['--referer', referer] : [])
  ];

  if (type === 'audio') {
    base.push(
      '-f', 'bestaudio/best',
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', '192K'
    );
  } else {
    // Requested quality at most, preferring H.264/AAC so Discord and WhatsApp can play it.
    base.push(...videoFormatArgs(height, maxMB));
    // MP4 merging is only forced for an explicit legacy quality/size request. In original mode
    // yt-dlp keeps the best compatible container and merely muxes separate streams (no encode).
    if (!original && maxMB) base.push('--merge-output-format', 'mp4');
  }

  const started = Date.now();
  const errors = [];

  for (const attempt of ytDlpAttempts(platform, cookies)) {
    const remaining = TIMEOUT_MS - (Date.now() - started);
    if (remaining < 10000) break;

    removeJobFiles(id);

    try {
      await runYtDlp([...base, ...attempt.args, url], remaining);
      const output = findOutput(id, type);
      if (!output) throw new Error('Extractor completed without an output file');
      return output;
    } catch (error) {
      errors.push(`${attempt.name}: ${error.message.slice(0, 200)}`);
    }
  }

  throw new Error(errors.join(' | ') || 'yt-dlp timed out');
}


const KNOWN_HOSTS = ['youtube.com', 'youtu.be', 'instagram.com', 'instagr.am', 'facebook.com', 'fb.watch', 'tiktok.com', 'x.com', 'twitter.com', 'reddit.com', 'redd.it', 'vimeo.com', 'soundcloud.com'];
function isKnownHost(url) {
  const h = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  return KNOWN_HOSTS.some(d => h === d || h.endsWith('.' + d));
}

// TikTok por servicios externos (tikwm → tikwm-alt → tiklydown → TIKTOK_APIS): primer enlace que baje un archivo real.
async function downloadTikTokApis(url, type, id) {
  let r;
  try { r = await require('./tiktokFast').resolve(url); }
  catch (e) { console.warn('[tiktok-fast]', String(e.message).slice(0, 160)); r = await require('./tiktokApis').resolve(url); }
  // Permanent independent TikWM provider: append its candidates without replacing
  // the own TikTok resolver. Cookie jar is optional and must be configured as a secret.
  try {
    // tiktokFast ya consultó TikWM en paralelo: no repetir (límite gratuito 1 petición/s ni abrir el navegador dos veces).
    if ((r.variants || []).some(v => /^(tikwm|tikorgzo)/.test(v.source || ''))) throw Object.assign(new Error('ya consultado en tiktokFast'), { quiet: true });
    const tikwm = await require('./tiktokTikwmOriginal').request(url);
    const existing = new Set((r.variants || []).flatMap(v => v.urls || []));
    const extra = tikwm.variants.filter(v => (v.urls || []).some(u => !existing.has(u)));
    if (extra.length) {
      r.variants = [...(r.variants || []), ...extra];
      r.video = [...(r.video || []), ...extra.flatMap(v => v.urls || [])];
      console.log(`[tiktok-tikwm-original] added=${extra.length} original=${extra.some(v => v.original) ? 'sí' : 'no'}`);
    }
  } catch (e) {
    if (!e.quiet) console.warn('[tiktok-tikwm-original] unavailable:', String(e.message).slice(0, 120));
  }
  if (type === 'audio') {
    if (!r.music) throw new Error(`${r.via} did not return an audio link`);
    const output = path.join(TEMP, `${id}.mp3`);
    await saveMedia(r.music, output, AbortSignal.timeout(Math.min(TIMEOUT_MS, 120000)), require('./tiktokQuality').headersFor(r.music, { Referer: 'https://www.tiktok.com/', ...r.headers }));
    return output;
  }

  // Mantener cada URL unida a su resolución/FPS evita perder la variante 4K al descargar.
  const fast = require('./tiktokFast');
  const candidates = typeof fast.pickVideoCandidates === 'function'
    ? fast.pickVideoCandidates(r._item || {})
    : (r.video || []).map((url) => ({ url, width: null, height: null, fps: null, source: 'legacy' }));
  // resolve() publica las URLs ya ordenadas; recuperar sus metadatos de variants.
  const enriched = [];
  for (const variant of (r.variants || [])) {
    for (const mediaUrl of (variant.urls || [])) enriched.push({ url: mediaUrl, width: variant.width, height: variant.height, fps: variant.fps, bitrate: variant.bitrate, source: variant.source || 'bitrateInfo' });
  }
  for (const mediaUrl of (r.video || [])) if (!enriched.some((x) => x.url === mediaUrl)) enriched.push({ url: mediaUrl, source: 'fallback' });
  const quality = require('./tiktokQuality');
  const ordered = quality.downloadOrder(enriched.length ? enriched : candidates);
  if (!ordered.length) throw new Error(`${r.via} did not return a video link`);

  const headers = { Referer: 'https://www.tiktok.com/', ...(r.headers?.Cookie ? { Cookie: r.headers.Cookie } : {}) };
  const attempts = [];
  let best = null;
  for (let i = 0; i < Math.min(ordered.length, 12); i++) {
    const candidate = ordered[i];
    const temp = path.join(TEMP, `${id}-tt-${i}.mp4`);
    try {
      await saveMedia(candidate.url, temp, AbortSignal.timeout(Math.min(TIMEOUT_MS, 180000)), quality.headersFor(candidate.url, headers));
      const probe = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,codec_name,bit_rate:format=bit_rate,duration', '-of', 'json', temp], 15000);
      const probeData = JSON.parse(probe.stdout || '{}');
      const actual = quality.fromProbe(probeData, fs.statSync(temp).size, candidate);
      const { width, height, fps, bitrate } = actual;
      console.log(`[tiktok-quality] candidate=${i + 1}/${ordered.length} declared=${candidate.width || '?'}x${candidate.height || '?'}@${candidate.fps || '?'} actual=${width || '?'}x${height || '?'}@${fps ? fps.toFixed(2) : '?'} bitrate=${bitrate || '?'} codec=${actual.codec || '?'} source=${candidate.source || 'url'}`);
      if (!best || quality.compare(actual, best.actual) < 0) {
        if (best?.file) fs.rmSync(best.file, { force: true });
        best = { file: temp, actual, width, height, fps, bitrate };
      } else fs.rmSync(temp, { force: true });
      // El archivo original (TikWM) ya verificado, o un 2160p, no puede ser superado por las demás variantes: no bajar el resto.
      if (best && best.file === temp && (quality.isOriginal(candidate) || quality.tier(width, height) >= 2160)) {
        console.log(`[tiktok-quality] corte temprano: ${quality.isOriginal(candidate) ? 'original verificado' : '2160p verificado'}`);
        break;
      }
    } catch (e) {
      attempts.push(`${candidate.width || '?'}x${candidate.height || '?'}: ${String(e.message).slice(0, 100)}`);
      fs.rmSync(temp, { force: true });
    }
  }
  if (!best) throw new Error(`${r.via}: no TikTok variant could be downloaded/probed (${attempts.join(' | ')})`);
  const output = path.join(TEMP, `${id}.mp4`);
  fs.renameSync(best.file, output);
  console.log(`[tiktok-quality] selected=${best.width}x${best.height}@${best.fps ? best.fps.toFixed(2) : '?'} verified=true`);
  return output;
}

// Audio de un archivo de video ya descargado (mp3).
async function toMp3(file, id) {
  const out = path.join(TEMP, `${id}.mp3`);
  await runCommand('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', out], 120000);
  fs.rmSync(file, { force: true });
  return out;
}

// Videos de páginas cualquiera. direct=true: solo si la dirección ya ES un archivo/lista (.mp4, .m3u8…); false: lee la página.
async function downloadWebMedia(url, type, id, referer, direct) {
  const web = require('./webMedia');
  await web.assertPublicUrl(url);
  let candidates; let browserHdr = null;
  if (direct) {
    if (!web.MEDIA_EXT.test(new URL(url).pathname + new URL(url).search)) throw new Error('Not a direct media link');
    candidates = [{ url, kind: web.kindOf(url) }];
  } else {
    const page = await web.scrape(url, { referer });
    if (!page.candidates.length) {
      // Último recurso: Chromium abre la página (pasa Cloudflare / JavaScript) y captura el video que pide el reproductor.
      try {
        const bs = require('./browserSniff');
        if (bs.enabled()) {
          const t0 = Date.now();
          const r = await bs.sniff(url);
          console.log(`[browser] ${r.candidates.length} medios en ${Date.now() - t0} ms para ${new URL(url).hostname} · ${r.diag || ''}`);
          if (r.candidates.length) {
            page.candidates = r.candidates; page.mediaPage = r.referer; page.browser = r;
          }
        }
      } catch (e) { console.warn('[browser] falló:', String(e.message).slice(0, 200)); }
    }
    if (!page.candidates.length) {
      // Reproductores incrustados que yt-dlp sí conoce (streamwish, filemoon, doodstream…): se prueba con cada iframe y la página como referer.
      const errs = [];
      for (const f of (page.iframes || []).slice(0, 3)) {
        try { await web.assertPublicUrl(f); removeJobFiles(id); return await downloadWithYtDlp(f, 'other', type, 1080, id, null, MAX_MB, page.url); }
        catch (e) { errs.push(e.message.slice(0, 80)); }
      }
      if (page.blocked) throw new Error(`The site blocks servers (HTTP ${page.status || '?'} / anti-bot challenge): it needs a real browser`);
      throw new Error(`The page shows no video${errs.length ? ` (iframes: ${errs.join(' / ')})` : ''}`);
    }
    candidates = page.candidates.filter(c => type === 'audio' ? true : c.kind !== 'audio');
    referer = referer || page.mediaPage || page.url;
    browserHdr = page.browser ? { 'User-Agent': page.browser.userAgent, ...(page.browser.cookie ? { Cookie: page.browser.cookie } : {}) } : null;
  }
  const errors = [];
  for (const c of candidates.slice(0, 5)) {
    try {
      await web.assertPublicUrl(c.url);
      const base = path.join(TEMP, `${id}.web`);
      let file;
      if (c.kind === 'hls' || c.kind === 'dash') {
        await runYtDlp([...commonArgs('other'), '--no-part', '--restrict-filenames', '--max-filesize', `${MAX_MB}M`,
          '--add-header', `Referer:${referer || url}`, ...(browserHdr ? ['--user-agent', browserHdr['User-Agent'], ...(browserHdr.Cookie ? ['--add-header', `Cookie:${browserHdr.Cookie}`] : [])] : []), '-o', `${base}.%(ext)s`, c.url], Math.max(15000, TIMEOUT_MS));
        file = fs.readdirSync(TEMP).filter(n => n.startsWith(`${id}.web.`)).map(n => path.join(TEMP, n))[0];
        if (!file) throw new Error('yt-dlp produced no file');
      } else {
        file = `${base}.${(c.url.split('?')[0].split('.').pop() || 'mp4').toLowerCase().slice(0, 4)}`;
        await saveMedia(c.url, file, AbortSignal.timeout(Math.min(TIMEOUT_MS, 180000)), { ...(referer ? { Referer: referer } : {}), ...(browserHdr || {}) }, true);
      }
      if (type === 'audio') return await toMp3(file, id);
      // Mantener el contenedor/extensión original. No transcodificar como fallback: si no se
      // puede entregar el stream sin pérdida, se prueba otro extractor.
      return file;
    } catch (e) { errors.push(e.message.slice(0, 100)); }
  }
  throw new Error(errors.join(' | ') || 'No media found');
}

// Every engine is a backup for the previous one.
async function downloadMedia(url, platform, type, quality, id, cookies, maxMB, referer = '') {
  const ytDlpEngine = ['yt-dlp', () => downloadWithYtDlp(url, platform, type, quality, id, cookies, maxMB, referer)];
  const engines = [ytDlpEngine];

  if (platform === 'instagram') {
    // Same rule as extraction: everything that works without the account goes first.
    const session = engines.pop();
    // flux-ig (API propia) es el principal. Si no logra 1080p y hay sesión, yt-dlp con sesión lo intenta; flux-ig vuelve a ser la opción al final.
    const fluxIg = async (needHD) => {
      const items = await require('./igFast').extract(url, cookies);
      const px = Math.max(0, ...items.filter(i => i.kind === 'video').map(i => (i.dash?.width || i.width || 0) * (i.dash?.height || i.height || 0)));
      if (needHD && cookies && px && px < 1080 * 1080 * 0.9) throw new Error(`flux-ig sin 1080p (${px}px)`);
      return downloadInstagramItems(items, type, id);
    };
    engines.push(['flux-ig', () => fluxIg(true)]);
    if (cookies) engines.push(session, ['flux-ig-720', () => fluxIg(false)]);
    engines.push(
      ['yt-dlp-public', () => downloadWithYtDlp(url, platform, type, quality, id, null, maxMB)],
      ['gallery-dl-public', async () =>
        downloadInstagramItems(await galleryDlItems(url, null), type, id)]
    );
    if (cookies) {
      engines.push(['gallery-dl', async () =>
        downloadInstagramItems(await galleryDlItems(url, cookies), type, id)]);
    }
    engines.push(['instagram-embed', async () =>
      downloadInstagramItems(await instagramEmbedItems(url), type, id)]);
  } else if (platform === 'tiktok') {
    // TikTok: Core propio + proveedor TikWM persistente como fuente adicional de variantes;
    // cada archivo se valida con FFprobe y se elige por resolución, FPS y bitrate reales.
    engines.unshift(['tiktok-original', () => downloadTikTokApis(url, type, id)]);
    engines.push(['cobalt', () => downloadWithCobalt(url, type, quality, id)]);
  } else if (platform === 'other' && !isKnownHost(url)) {
    // Página cualquiera: archivo directo, o el video que muestra la página (<video>, og:video, HLS…).
    engines.unshift(['web-direct', () => downloadWebMedia(url, type, id, referer, true)]);
    engines.push(['web-page', () => downloadWebMedia(url, type, id, referer, false)]);
  } else {
    engines.push(['cobalt', () => downloadWithCobalt(url, type, quality, id)]);
  }

  const errors = [];

  for (const [name, run] of engines) {
    removeJobFiles(id);

    try {
      const output = await run();
      console.log(`[download] ${platform} ${type} OK via ${name}`);
      return { output, engine: name };
    } catch (error) {
      console.warn(`[fallback] ${name} failed for ${platform}: ${error.message.slice(0, 400)}`);
      errors.push(`${name}: ${error.message.slice(0, 220)}`);
    }
  }

  throw new Error(`All download methods failed. ${errors.join(' || ')}`);
}

app.get('/api/v1/health', (_req, res) => res.json({
  tikwmDeveloperApi: Boolean(process.env.TIKTOK_TIKWM_API_KEY),
  ok: true,
  service: 'flux-media-api',
  version: '1.4.8',
  ytDlp: 'managed by container',
  galleryDl: 'managed by container',
  cobaltFallback: cobaltInstances().length > 0,
  cobaltInstances: cobaltInstances().length,
  activeDownloads: active,
  maxConcurrent: MAX_CONCURRENT,
  configuredKeys: keys.map(k => k.name),
  uptimeSeconds: Math.floor(process.uptime())
}));

app.get('/api/v1/capabilities', auth, (_req, res) => res.json({
  platforms: ['youtube', 'instagram', 'tiktok', 'facebook', 'x', 'reddit', 'vimeo', 'soundcloud', 'any-web-page'],
  tiktok: ['fast own extractor (/api/v1/tiktok/info, /download)', 'video', 'photos', 'live-photos', 'fallbacks: flux-tiktok → yt-dlp → tikwm → tikwm-alt → tiklydown → TIKTOK_APIS → cobalt'],
  web: ['direct files', 'video/source/og:video tags', 'HLS/DASH', 'referer param', 'blocks private/internal addresses'],
  operations: ['extract', 'download', 'search', 'identify'],
  youtube: ['mp3', 'video', 'shorts'],
  instagram: ['photos-album-metadata', 'separate-videos'],
  formats: ['mp4', 'mp3', 'jpg', 'jpeg', 'png', 'webp'],
  fallback: {
    enabled: cobaltInstances().length > 0,
    engine: 'Cobalt',
    appliesTo: 'Every platform when the previous engine fails (Instagram also uses gallery-dl and the public embed page)'
  },
  note: 'Availability depends on platform access, extractor support, valid sessions and content permissions.'
}));

async function extractHandler(req, res) {
  let cookies;

  try {
    const url = parseAllowedUrl(req.query.url);
    await require('./webMedia').assertPublicUrl(url);
    const platform = platformFor(url);
    const referer = String(req.query.referer || '').slice(0, 500);

    await withSlot(async () => {
      cookies = cookieFile(platform, url);

      if (platform === 'instagram') {
        return res.json(await extractInstagram(url, cookies, { nocache: req.query.nocache === '1' }));
      }

      // Publicaciones de la pestaña Comunidad de YouTube (imágenes): cobalt/yt-dlp no las soportan.
      if (platform === 'youtube' && require('./ytPost').isPost(url)) {
        const post = await require('./ytPost').extract(url);
        console.log(`[extract] youtube post OK: ${post.photo_count} imágenes`);
        return res.json(post);
      }

      // TikTok: posts de fotos y live photos (cada foto con su clip). Si es un video normal sigue el flujo de siempre.
      if (/(^|\.)tiktok\.com$/i.test(new URL(url).hostname)) {
        try {
          const post = await require('./tiktokPost').extract(url, { runGalleryDl });
          if (post) { console.log(`[extract] tiktok OK via ${post.extractor}: ${post.photo_count} fotos, ${post.video_count} clips`); return res.json(post); }
        } catch (error) { console.warn('[extract] tiktok fotos:', error.message.slice(0, 200)); }
      }

      let info;
      const errors = [];

      for (const attempt of ytDlpAttempts(platform, cookies)) {
        try {
          const { stdout } = await runYtDlp([
            '--dump-single-json',
            '--skip-download',
            ...commonArgs(platform),
            ...attempt.args,
            url
          ], Math.min(TIMEOUT_MS, 60000));

          info = JSON.parse(stdout.trim().split('\n').pop());
          break;
        } catch (error) {
          errors.push(`${attempt.name}: ${error.message.slice(0, 200)}`);
        }
      }

      // YouTube blocks server IPs often: oEmbed still gives title, author and thumbnail.
      if (!info && platform === 'youtube') {
        try {
          const response = await fetch(
            `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`,
            { signal: AbortSignal.timeout(10000) }
          );
          if (response.ok) {
            const data = await response.json();
            info = {
              title: data.title,
              uploader: data.author_name,
              thumbnail: data.thumbnail_url,
              extractor: 'oembed'
            };
          }
        } catch {}
      }

      // TikTok: si yt-dlp falla, los servicios externos dan al menos título, autor y miniatura.
      if (!info && platform === 'tiktok') {
        try {
          const r = await require('./tiktokApis').resolve(url);
          return res.json({ id: r.meta.id || null, title: r.meta.title || null, uploader: r.meta.author || null, duration: r.meta.duration || null, webpage_url: url, thumbnail: r.meta.cover || r.images[0] || null,
            ext: 'mp4', platform, media_type: r.images.length && !r.video.length ? 'photo' : 'video', extractor: r.via, photos: r.images.map((u, i) => ({ index: i + 1, url: u })), photo_count: r.images.length });
        } catch (error) { errors.push(`tiktok-apis: ${error.message.slice(0, 200)}`); }
      }

      // Página cualquiera: lo que muestre la página (como Chrome).
      if (!info && platform === 'other' && !isKnownHost(url)) {
        try {
          const page = await require('./webMedia').scrape(url, { referer });
          if (page.candidates.length) {
            const videos = page.candidates.filter(c => c.kind !== 'audio').map((c, i) => ({ index: i + 1, url: c.url, kind: c.kind, source: c.source }));
            return res.json({ id: null, title: page.title, uploader: null, duration: null, webpage_url: page.url, thumbnail: page.thumbnail, ext: null, platform: 'web',
              media_type: videos.length ? 'video' : 'audio', extractor: 'web-page', video_count: videos.length, videos, audios: page.candidates.filter(c => c.kind === 'audio').map((c, i) => ({ index: i + 1, url: c.url })) });
          }
          errors.push('web-page: no video found on the page');
        } catch (error) { errors.push(`web-page: ${error.message.slice(0, 200)}`); }
      }

      if (!info) {
        throw new Error(`Extraction failed. ${errors.join(' | ')}`);
      }

      const short = platform === 'youtube' && isYouTubeShort(url);

      // Inventario automático de variantes que expone el extractor/CDN. No se envía
      // ningún menú al bot: sirve para diagnosticar y elegir la mejor pista disponible.
      const availableFormats = (info.formats || [])
        .filter(f => f && f.vcodec && f.vcodec !== 'none' && (f.url || f.format_id))
        .map(f => ({
          format_id: f.format_id || null,
          ext: f.ext || null,
          width: Number(f.width) || null,
          height: Number(f.height) || null,
          fps: Number(f.fps) || null,
          vcodec: f.vcodec || null,
          acodec: f.acodec || null,
          tbr: Number(f.tbr) || null,
          vbr: Number(f.vbr) || null,
          abr: Number(f.abr) || null,
          filesize: Number(f.filesize) || Number(f.filesize_approx) || null,
          format_note: f.format_note || null,
          protocol: f.protocol || null,
          has_audio: !!(f.acodec && f.acodec !== 'none'),
          has_video: true
        }))
        .sort((a, b) => ((b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)) ||
          ((b.fps || 0) - (a.fps || 0)) || ((b.tbr || 0) - (a.tbr || 0)))
        .slice(0, 80);

      res.json({
        id: info.id || null,
        title: info.title || null,
        uploader: info.uploader || info.channel || null,
        duration: info.duration || null,
        webpage_url: info.webpage_url || url,
        thumbnail: info.thumbnail || null,
        ext: info.ext || null,
        platform,
        media_type: short ? 'short' : (platform === 'youtube' ? 'video' : null),
        extractor: info.extractor_key || info.extractor || null,
        available_formats: availableFormats,
        best_available: availableFormats[0] || null,
        // Estadísticas (las usa /ytcheck): solo aparecen las que el sitio entrega
        stats: info.view_count != null || info.like_count != null ? {
          views: info.view_count ?? null, likes: info.like_count ?? null, comments: info.comment_count ?? null,
          subscribers: info.channel_follower_count ?? null, upload_date: info.upload_date || null, release_timestamp: info.release_timestamp || null,
          channel: info.channel || info.uploader || null, channel_url: info.channel_url || null, verified: info.channel_is_verified ?? null,
          width: info.width || null, height: info.height || null, fps: info.fps || null, live: !!info.is_live, age_limit: info.age_limit || 0,
          categories: info.categories || [], tags: (info.tags || []).length,
          formats: [...new Set(availableFormats.map(f => f.height).filter(Boolean))].sort((a, b) => b - a).slice(0, 12)
        } : null
      });
    });
  } catch (e) {
    if (!res.headersSent) {
      res.status(e.status || 422).json({ error: e.message });
    }
  } finally {
    if (cookies) fs.rmSync(cookies, { force: true });
  }
}


// ─── TikTok rápido (extractor propio, src/tiktokFast.js) ─────────────────────
// GET /api/v1/tiktok/info?url=…      → JSON con video sin marca, fotos, música, autor y estadísticas (y el enlace de descarga por este servidor)
// GET /api/v1/tiktok/download?url=…&type=video|audio|image&index=1 → el archivo, en streaming (sin pasar por disco)
const tiktokUrlOf = (req) => {
  const url = String(req.query.url || '').trim();
  if (!/^https?:\/\/([a-z0-9-]+\.)?tiktok\.com\//i.test(url)) { const e = new Error('Send a TikTok link in ?url='); e.status = 400; throw e; }
  return url;
};
app.get('/api/v1/tiktok/info', auth, async (req, res) => {
  const t0 = Date.now();
  try {
    const url = tiktokUrlOf(req);
    const r = await require('./tiktokFast').resolve(url);
    const { headers: _h, ...pub } = r;
    res.json({ ok: true, ms: Date.now() - t0, ...pub, download: `/api/v1/tiktok/download?url=${encodeURIComponent(url)}` });
  } catch (e) { res.status(e.status || 502).json({ ok: false, error: String(e.message).slice(0, 300), ms: Date.now() - t0 }); }
});
app.get('/api/v1/tiktok/download', auth, async (req, res) => {
  try {
    const url = tiktokUrlOf(req);
    const type = String(req.query.type || 'video').toLowerCase();
    const idx = Math.max(1, Number(req.query.index) || 1);
    const r = await require('./tiktokFast').resolve(url);
    const quality = require('./tiktokQuality');
    const ranked = quality.downloadOrder((r.variants || []).flatMap(v => (v.urls || []).map(u => ({ ...v, url: u }))));
    const links = type === 'audio' ? [r.music].filter(Boolean) : type === 'image' ? [r.images[idx - 1]].filter(Boolean)
      : [...new Set([...ranked.map(c => c.url), ...r.video])];
    if (!links.length) return res.status(404).json({ ok: false, error: `This post has no ${type}` });
    let lastError = 'unknown';
    for (const link of links.slice(0, 3)) {
      try {
        const up = await fetch(link, { redirect: 'follow', headers: { 'User-Agent': UA, ...quality.headersFor(link, r.headers) }, signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, 120000)) });
        const ct = String(up.headers.get('content-type') || '');
        if (!up.ok || !up.body || /text\/html|application\/json/i.test(ct)) { lastError = `HTTP ${up.status}`; continue; }
        const ext = type === 'audio' ? 'mp3' : type === 'image' ? 'jpg' : 'mp4';
        res.set({ 'Content-Type': ct || (type === 'audio' ? 'audio/mpeg' : type === 'image' ? 'image/jpeg' : 'video/mp4'), 'Content-Disposition': `inline; filename="tiktok-${r.id || 'post'}.${ext}"`, 'Cache-Control': 'private, max-age=300' });
        const len = up.headers.get('content-length'); if (len) res.set('Content-Length', len);
        return require('stream').Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
      } catch (e) { lastError = e.message; }
    }
    require('./tiktokFast').forget(url);
    res.status(502).json({ ok: false, error: `Could not download: ${lastError}` });
  } catch (e) { if (!res.headersSent) res.status(e.status || 502).json({ ok: false, error: String(e.message).slice(0, 300) }); }
});

app.get('/api/v1/extract', auth, extractHandler);
app.get('/api/youtube/extract', auth, extractHandler);

async function downloadHandler(req, res) {
  let cookies;
  let output;
  const id = crypto.randomUUID();

  try {
    const url = parseAllowedUrl(req.query.url || req.body?.url);
    await require('./webMedia').assertPublicUrl(url);
    const platform = platformFor(url);
    const referer = String(req.query.referer || req.body?.referer || '').slice(0, 500);

    let type = String(req.query.type || req.body?.type || 'video').toLowerCase();
    if (type === 'mp3') type = 'audio';

    if (!['video', 'audio'].includes(type)) {
      return res.status(400).json({ error: 'type must be video, audio or mp3' });
    }

    const qualityRaw = String(req.query.quality || req.body?.quality || 'best').toLowerCase();
    const quality = /^(best|original|worst)$/.test(qualityRaw)
      ? qualityRaw
      : (qualityRaw.replace(/[^0-9]/g, '').slice(0, 4) || 'best');

    // Optional size target in MB for videos (10–MAX_DOWNLOAD_MB).
    const wantedMB = Math.floor(Number(req.query.maxmb || req.body?.maxmb) || 0);
    const maxMB = wantedMB >= 10 ? Math.min(wantedMB, MAX_MB) : 0;

    await withSlot(async () => {
      cookies = cookieFile(platform, url);

      const result = await downloadMedia(url, platform, type, quality, id, cookies, maxMB, referer);
      output = result.output;

      const stat = fs.statSync(output);
      if (!stat.size || stat.size > MAX_MB * 1048576) {
        throw new Error('Output is empty or exceeds configured size limit');
      }

      const ext = path.extname(output).slice(1).toLowerCase() ||
        (type === 'audio' ? 'mp3' : 'mp4');

      res.setHeader(
        'Content-Type',
        type === 'audio'
          ? 'audio/mpeg'
          : ext === 'mp4'
            ? 'video/mp4'
            : 'application/octet-stream'
      );
      res.setHeader('Content-Length', stat.size);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeFilename(path.basename(output), `media.${ext}`)}"`
      );
      res.setHeader('X-Flux-Platform', platform);
      res.setHeader('X-Flux-Format', ext);
      res.setHeader('X-Flux-Extractor', result.engine);
      res.setHeader(
        'X-Flux-Media-Type',
        platform === 'youtube' && isYouTubeShort(url) ? 'short' : type
      );

      try {
        const rs = fs.createReadStream(output);
        rs.on('error', () => {}); // si el cliente corta y el archivo se borra mientras abre, no debe tumbar el servidor
        await pipeline(rs, res);
      } catch (streamError) {
        if (!res.destroyed) res.destroy(streamError);
        throw streamError;
      }
    });
  } catch (e) {
    if (!res.headersSent && !res.destroyed) {
      res.status(e.status || 422).json({ error: e.message });
    } else if (!res.destroyed) {
      res.destroy(e);
    }
  } finally {
    if (cookies) fs.rmSync(cookies, { force: true });
    removeJobFiles(id);
  }
}

app.get('/api/youtube/download', auth, downloadHandler);
app.get('/api/v1/download', auth, downloadHandler);
app.post('/api/v1/download', auth, downloadHandler);
app.get('/api/instagram/download', auth, downloadHandler);

search.register(app, auth);
require('./musicId').register(app, auth);
require('./aspect').register(app, auth);

app.use((err, _req, res, _next) => {
  console.error('[api] request error:', err.message);
  if (!res.headersSent) {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'File too large' });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// IG_PROBE_URL=<public post links, comma separated> → at boot, logs which Instagram methods work from this server.
async function probeInstagram() {
  for (const url of String(process.env.IG_PROBE_URL || '').split(',').map(u => u.trim()).filter(Boolean)) {
    await probeInstagramPost(url);
  }
}

async function probeInstagramPost(url) {
  const cookies = cookieFile('instagram');

  try {
    for (const [name, run] of instagramMethods(url, cookies)) {
      const started = Date.now();
      try {
        const items = await run();
        const videos = items.filter(i => i.kind === 'video').length;
        const meta = Object.keys(items.meta || {}).join(',') || 'none';
        console.log(`[probe] ig ${url.split('/').filter(Boolean).pop()} ${name}: OK photos=${items.length - videos} videos=${videos} data=${meta} ${Date.now() - started}ms`);
      } catch (error) {
        console.log(`[probe] ig ${url.split('/').filter(Boolean).pop()} ${name}: FAIL ${error.message.replace(/\s+/g, ' ').slice(0, 200)} ${Date.now() - started}ms`);
      }
    }
  } finally {
    if (cookies) fs.rmSync(cookies, { force: true });
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[boot] Flux Media API listening on ${PORT}`);
  console.log(`[boot] Cobalt fallback: ${cobaltInstances().map(i => new URL(i.base).host).join(', ') || 'disabled'}`);
  probeInstagram().catch(e => console.log(`[probe] ig: ${e.message}`));
  search.selfTest();
});

// Red de seguridad: un error suelto de un stream/archivo no debe reiniciar toda la API.
process.on('uncaughtException', (e) => console.error('[uncaught]', e?.code || '', e?.message || e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e?.message || e));
