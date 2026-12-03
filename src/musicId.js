'use strict';
/**
 * musicId.js — reconocimiento de canciones en la API (Shazam + AudD opcional + variantes de velocidad/filtros + Google).
 * POST /api/v1/music/identify?title=&desc=  (cuerpo = audio/video crudo) → { ok, found, result }
 * Variables: AUDD_TOKEN (opcional), SERPAPI_KEY (opcional, Google real), DISABLE_SHAZAM, MUSIC_MAX_SEC.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execP = promisify(execFile);

const MAX_MB = Number(process.env.MUSIC_MAX_MB) || 40;
let shazam = null;
let busy = 0;
const MAX_BUSY = Number(process.env.MUSIC_CONCURRENCY) || 2;

const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ' ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2);

function fromShazam(r) {
  const t = r?.track; if (!t?.title) return null;
  const flat = JSON.stringify(t);
  const find = (re) => (flat.match(re) || [])[0]?.replace(/\\u0026/g, '&');
  const meta = (t.sections?.find((s) => s.type === 'SONG')?.metadata) ?? [];
  const m = (n) => meta.find((x) => x.title?.toLowerCase() === n)?.text;
  return {
    title: t.title, artist: t.subtitle || t.artists?.[0]?.name || '', album: m('album'), year: m('released'), genre: t.genres?.primary,
    cover: t.images?.coverarthq || t.images?.coverart, shazamUrl: t.url || t.share?.href,
    spotifyUrl: find(/https:\/\/open\.spotify\.com\/(?:track|album)\/[A-Za-z0-9]+/),
    appleUrl: find(/https:\/\/music\.apple\.com\/[^"\s\\]+/),
    youtubeUrl: find(/https:\/\/(?:www\.)?youtube\.com\/watch\?v=[\w-]+/),
  };
}

async function clip(inPath, dir, i, { st = 0, len = 14, speed = 1, filt = '', enhance = false }) {
  const out = path.join(dir, `c${i}.wav`);
  const af = [];
  if (speed !== 1) af.push('aresample=44100', `asetrate=${Math.round(44100 * speed)}`, 'aresample=16000');
  if (filt) af.push(filt);
  if (enhance) af.push('highpass=f=80', 'lowpass=f=7500', 'dynaudnorm=f=150:g=15');
  const args = ['-y', '-ss', String(Math.max(0, st)), '-t', String(Math.round(len * (speed > 1 ? speed : 1))), '-i', inPath, '-vn', '-ac', '1', '-ar', '16000'];
  if (af.length) args.push('-af', af.join(','));
  args.push(out);
  await execP('ffmpeg', ['-loglevel', 'error', ...args], { timeout: 60_000 });
  return out;
}

async function engines(wav) {
  const found = [];
  if (process.env.DISABLE_SHAZAM !== 'true') {
    try {
      if (!shazam) { const { Shazam } = require('node-shazam'); shazam = new Shazam(); }
      const r = fromShazam(await shazam.recognise(wav, 'en-US')); if (r) return { ...r, source: 'Shazam' };
    } catch (e) { found.push(`shazam:${String(e.message).slice(0, 60)}`); }
  }
  for (const token of String(process.env.AUDD_TOKEN || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    try {
      const form = new FormData();
      form.append('api_token', token); form.append('return', 'spotify,apple_music');
      form.append('file', new Blob([fs.readFileSync(wav)]), 'clip.wav');
      const j = await (await fetch('https://api.audd.io/', { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) })).json();
      if (j?.result?.title) return { title: j.result.title, artist: j.result.artist || '', album: j.result.album, year: j.result.release_date?.slice(0, 4), spotifyUrl: j.result.spotify?.external_urls?.spotify, appleUrl: j.result.apple_music?.url, source: 'AudD' };
    } catch { /* siguiente token */ }
  }
  return null;
}

async function googleSong(query) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (q.length < 6) return null;
  const parse = (title) => {
    const t = String(title || '').replace(/\s*[|·•]\s*(Genius|Musixmatch|AZLyrics|Spotify|YouTube|Apple Music|Shazam|Last\.fm|Deezer).*$/i, '').replace(/\s*\((?:official|lyrics?|video|audio|letra|slowed|reverb)[^)]*\)/gi, '').replace(/\s+(lyrics|letra|letras)\b.*$/i, '').trim();
    const m = t.match(/^(.{2,80}?)\s+[-–—]\s+(.{2,80})$/); if (m) return { artist: m[1].trim(), title: m[2].trim() };
    const b = t.match(/^(.{2,80}?)\s+by\s+(.{2,60})$/i); return b ? { title: b[1].trim(), artist: b[2].trim() } : null;
  };
  const GOOD = /(genius\.com|musixmatch\.com|azlyrics\.com|letras\.|lyrics\.com|youtube\.com|youtu\.be|spotify\.com|music\.apple\.com|shazam\.com|last\.fm|deezer\.com)/i;
  try {
    const key = process.env.SERPAPI_KEY;
    if (key) {
      const j = await (await fetch(`https://serpapi.com/search.json?engine=google&q=${encodeURIComponent(q)}&hl=en&num=8&api_key=${key}`, { signal: AbortSignal.timeout(15_000) })).json();
      const kg = j.knowledge_graph;
      if (kg?.title && /song|music|single/i.test(`${kg.type || ''}`)) return { title: kg.title, artist: String(kg.artist || kg.subtitle || '').replace(/^by\s+/i, ''), source: 'Google' };
      for (const o of j.organic_results || []) { if (GOOD.test(o.link || '')) { const p = parse(o.title); if (p) return { ...p, source: 'Google' }; } }
      return null;
    }
    const html = await (await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124 Safari/537.36' }, signal: AbortSignal.timeout(15_000) })).text();
    for (const m of html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      const link = decodeURIComponent(String(m[1]).replace(/^.*uddg=/, '').split('&')[0]);
      if (!GOOD.test(link)) continue;
      const p = parse(m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#x27;/g, "'")); if (p) return { ...p, source: 'Google' };
    }
  } catch { /* sin resultado */ }
  return null;
}

async function identify(buffer, { title = '', desc = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mid-'));
  try {
    const inPath = path.join(dir, 'in.bin'); fs.writeFileSync(inPath, buffer);
    let dur = 0;
    try { dur = parseFloat((await execP('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', inPath], { timeout: 15_000 })).stdout) || 0; } catch { /* sin duración */ }
    // Etiquetas dentro del archivo
    try {
      const t = JSON.parse((await execP('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=title,artist,album', '-of', 'json', inPath], { timeout: 15_000 })).stdout || '{}').format?.tags || {};
      const lc = Object.fromEntries(Object.entries(t).map(([k, v]) => [k.toLowerCase(), v]));
      if (lc.title && lc.artist && !/^(original (sound|audio)|sonido original|tiktok)/i.test(lc.title)) return { title: lc.title, artist: lc.artist, album: lc.album, source: 'File tags' };
    } catch { /* sin etiquetas */ }
    const starts = [0]; if (dur > 24) starts.push(Math.floor(dur * 0.35) - 6); if (dur > 45) starts.push(Math.floor(dur * 0.65) - 6); if (dur > 80) starts.push(Math.floor(dur * 0.85) - 6);
    const mid = starts[Math.min(1, starts.length - 1)];
    const plan = starts.map((st) => ({ st }));
    plan.push({ st: mid, enhance: true, len: 18 });
    for (const speed of [1.25, 1.15, 1.4, 0.9, 0.8, 1.1]) plan.push({ st: mid, speed, len: 16 });
    const FILTERS = ['adeclip,volume=0.4,alimiter=limit=0.8', 'highpass=f=250,lowpass=f=5000,volume=0.5,dynaudnorm=f=120', 'bandpass=f=1800:width_type=h:w=3000,dynaudnorm=f=100', 'afftdn=nf=-25,adeclick,dynaudnorm=f=150:g=12'];
    const pts = [0.15, 0.4, 0.6, 0.8].map((f) => Math.max(0, Math.floor((dur || 20) * f)));
    for (const filt of FILTERS) for (const st of pts) plan.push({ st, filt, len: 12 });
    const deadline = Date.now() + (Number(process.env.MUSIC_MAX_SEC) || 150) * 1000;
    const votes = new Map(); let i = 0;
    for (const step of plan) {
      if (Date.now() > deadline) break;
      let wav; try { wav = await clip(inPath, dir, i++, step); } catch { continue; }
      const r = await engines(wav).catch(() => null);
      if (!r) continue;
      if (!step.speed && !step.filt) return r;
      const k = norm(`${r.title} ${r.artist}`).join(' ');
      const v = votes.get(k) || { r, steps: new Set() }; v.steps.add(`${step.st}|${step.speed || 1}|${step.filt || ''}`); votes.set(k, v);
      if (v.steps.size >= 2) return { ...r, source: `${r.source} (variant)` };
    }
    const best = [...votes.values()].sort((a, b) => b.steps.size - a.steps.size)[0];
    const clean = (x) => String(x || '').replace(/#\S+|https?:\/\/\S+|original (sound|audio)|sonido original/gi, '').replace(/\s+/g, ' ').trim();
    const plausible = (r, q) => { const qw = new Set(norm(q)); const tw = norm(r.title); return tw.length ? tw.filter((w) => qw.has(w)).length / tw.length >= 0.6 : false; };
    for (const q of [title, desc].map(clean).filter((x) => x.length >= 6)) {
      const g = await googleSong(`${q} song`); if (g && plausible(g, q)) return g;
    }
    return best ? { ...best.r, approx: true } : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function register(app, auth) {
  app.post('/api/v1/music/identify', auth, express.raw({ type: () => true, limit: `${MAX_MB}mb` }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: 'Send the audio/video as the request body' });
    if (busy >= MAX_BUSY) return res.status(429).json({ ok: false, error: 'Busy, try again in a moment' });
    busy++;
    try {
      const result = await identify(req.body, { title: String(req.query.title || ''), desc: String(req.query.desc || '') });
      console.log(`[music] ${req.clientName} → ${result ? `${result.title} (${result.source})` : 'none'}`);
      res.json({ ok: true, found: !!result, result });
    } catch (e) { console.warn('[music]', e.message); res.status(502).json({ ok: false, error: 'Recognition failed' }); }
    finally { busy--; }
  });
}

module.exports = { register, identify, googleSong };
