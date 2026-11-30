'use strict';
/**
 * Búsquedas de la API (SFW por defecto):
 *
 *   GET  /api/v1/search?q=<nombre>&type=anime|manga|manhwa|manhua|series|movie
 *   POST /api/v1/identify?type=anime|manga&origin=Manhwa|Manhua&only=SauceNAO,IQDB   (cuerpo = imagen, sticker, GIF o video)
 *
 * identify sin `adult` y con una imagen +18: `restricted: true` y ninguna ficha (no se ofrece otra obra en su lugar).
 *
 * +18: `adult=1` (mezclados) o `adult=only`, solo para las claves de ADULT_CLIENTS (por defecto "flux"). Los +18 van
 * en texto: sin imagen ni vista previa, y nunca nada relacionado con menores (filtro de catalog.js).
 *
 * Variables opcionales: SAUCENAO_KEY, SERPAPI_KEY, TMDB_KEY, TRACEMOE_KEY,
 * LENS_CLIENTS (claves que pueden gastar búsquedas de Google Lens; por defecto "flux,whatsapp"),
 * MAX_CONCURRENT_SEARCHES (3), MAX_SEARCH_UPLOAD_MB (40).
 */
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const catalog = require('./catalog');
const imagesearch = require('./imagesearch');
const engines = require('./engines');

const MAX_ACTIVE = Math.max(1, Number(process.env.MAX_CONCURRENT_SEARCHES || 3));
const MAX_WAITING = 20;
const MAX_UPLOAD_MB = Math.max(1, Number(process.env.MAX_SEARCH_UPLOAD_MB || 40));
const TYPES = {
  anime: { type: 'ANIME', origin: null }, manga: { type: 'MANGA', origin: null },
  manhwa: { type: 'MANGA', origin: 'Manhwa' }, manhua: { type: 'MANGA', origin: 'Manhua' },
};
const ONLY = ['trace.moe', 'SauceNAO', 'IQDB'];

const has = (name) => !!String(process.env[name] || '').trim();
const lensAllowed = (client) => String(process.env.LENS_CLIENTS ?? 'flux,whatsapp').split(',').map((s) => s.trim()).includes(client);
const fail = (status, message) => Object.assign(new Error(message), { status });
const adultAllowed = (client) => String(process.env.ADULT_CLIENTS ?? 'flux').split(',').map((s) => s.trim()).includes(client);

/** '' (solo SFW) · '1' (también +18) · 'only' (solo +18). */
function adultMode(req) {
  const mode = String(req.query.adult || '').toLowerCase();
  if (!['1', 'only'].includes(mode)) return '';
  if (!adultAllowed(req.clientName)) throw fail(403, 'Adult search is not enabled for this key');
  return mode;
}

// Cola propia: las búsquedas no ocupan los turnos de descarga.
let active = 0;
const waiting = [];
function next() {
  while (active < MAX_ACTIVE && waiting.length) { active++; waiting.shift()(); }
}
function queued(fn) {
  if (waiting.length >= MAX_WAITING) return Promise.reject(fail(429, 'Server is busy; retry shortly'));
  return new Promise((resolve, reject) => {
    waiting.push(() => Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); }));
    next();
  });
}

// ─── Fotogramas ──────────────────────────────────────────────────────────────

/** Formato según los primeros bytes. Solo estos pasan a ffmpeg, y con el lector fijado (nada de listas de reproducción). */
function sniff(buf) {
  const ascii = (from, to) => buf.toString('latin1', from, to);
  if (buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { demuxer: 'jpeg_pipe', jpeg: true };
  if (ascii(1, 4) === 'PNG') return { demuxer: 'png_pipe' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { demuxer: 'webp_pipe' };
  if (ascii(0, 4) === 'GIF8') return { demuxer: 'gif', animated: true };
  if (ascii(4, 8) === 'ftyp') return { demuxer: 'mov', animated: true };
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return { demuxer: 'matroska', animated: true };
  return null;
}

function run(command, args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => { if (out.length < 10_000) out += d; });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); if (code === 0) resolve(out); else reject(new Error(`${command} exited ${code}`)); });
  });
}

/** Imagen → 1 fotograma JPEG; video / GIF → hasta 4 repartidos por su duración. */
async function framesOf(buf) {
  const kind = sniff(buf);
  if (!kind) throw fail(415, 'Send a JPG, PNG, WEBP, GIF, MP4, MOV or WEBM file');
  if (kind.jpeg) return [buf];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnd-'));
  try {
    const input = path.join(dir, 'in');
    fs.writeFileSync(input, buf);
    const source = ['-protocol_whitelist', 'file', '-f', kind.demuxer];
    let duration = 0;
    if (kind.animated) {
      try { duration = parseFloat(await run('ffprobe', ['-v', 'error', ...source, '-show_entries', 'format=duration', '-of', 'csv=p=0', input])) || 0; } catch { /* sin duración */ }
    }
    const times = duration > 2 ? [0.2, 0.4, 0.6, 0.8].map((f) => (duration * f).toFixed(2)) : ['0'];
    const frames = [];
    for (let i = 0; i < times.length; i++) {
      const output = path.join(dir, `f${i}.jpg`);
      try {
        await run('ffmpeg', ['-v', 'error', '-y', '-ss', times[i], ...source, '-i', input, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', output]);
        const frame = fs.readFileSync(output);
        if (frame.length > 1000) frames.push(frame);
      } catch { /* siguiente fotograma */ }
    }
    if (!frames.length) throw fail(422, 'Could not extract an image from that file');
    return frames;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ─── Búsquedas ───────────────────────────────────────────────────────────────

/** Ficha sin los campos internos del filtro (la API ya filtró). */
const card = (m) => {
  if (!m) return null;
  const { fullAbout, tags, position, popularity, ...rest } = m;
  if (rest.adult) { rest.image = null; if ('preview' in rest) rest.preview = null; } // +18: solo texto
  return { ...rest, ...(rest.alt ? { alt: rest.alt.slice(0, 40) } : {}) };
};

async function byName(q, type, adult = '') {
  if (type === 'series' || type === 'movie') {
    const found = await engines.firstOf(type === 'series'
      ? [() => engines.tmdb(q, 'tv'), () => engines.tvmaze(q)]
      : [() => engines.tmdb(q, 'movie'), () => engines.itunesMovie(q), () => engines.wiki(q)]);
    return { results: found ? [found] : [], failed: false };
  }
  if (catalog.forbiddenQuery(q, adult === 'only')) throw fail(400, "I can't search for that");
  return catalog.search(q, { ...TYPES[type], adult: !!adult, onlyAdult: adult === 'only' });
}

async function identifyFile(buf, { type, origin, only, client, adult = false }) {
  const frames = await framesOf(buf);
  const { best, guess, errs } = await engines.identify(frames, { only, adult });
  const lens = has('SERPAPI_KEY') && lensAllowed(client);
  let possible = []; let log = []; let restricted = false;
  if (!best) {
    const more = await imagesearch.find(frames[Math.floor((frames.length - 1) / 2)], { type, origin, adult, lens });
    possible = more.matches; log = more.log; restricted = !!more.restricted;
    console.log(`[search] respaldos: ${log.join(' | ') || 'ninguno'} → ${possible.length} confirmadas${restricted ? ' (+18, no pedido)' : ''}`);
  }
  return {
    match: card(best), guess: best || !guess ? null : card(guess), possible: possible.filter((m) => adult || !m.adult).map(card), restricted,
    engines: { saucenao: has('SAUCENAO_KEY'), lens },
    lensUsed: log.some((l) => /^Lens: \d/.test(l)),
    errors: [...errs, ...log.filter((l) => /ERROR/.test(l))].length,
  };
}

// ─── Rutas ───────────────────────────────────────────────────────────────────

function register(app, auth) {
  const handle = (fn) => async (req, res) => {
    try {
      res.json({ ok: true, ...(await fn(req)) });
    } catch (error) {
      const status = error.status || 502;
      console.warn(`[search] ${req.path} (${req.clientName}): ${error.message}`);
      res.status(status).json({ ok: false, error: error.status ? error.message : 'Search failed' });
    }
  };

  app.get('/api/v1/search', auth, handle(async (req) => {
    const q = String(req.query.q || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const type = String(req.query.type || 'anime').toLowerCase();
    if (!q) throw fail(400, 'Missing q');
    if (!Object.hasOwn(TYPES, type) && type !== 'series' && type !== 'movie') throw fail(400, 'type must be anime, manga, manhwa, manhua, series or movie');
    const adult = adultMode(req);
    const { results, failed } = await queued(() => byName(q, type, adult));
    if (failed) throw fail(502, 'The search sources are not answering right now');
    console.log(`[search] ${req.clientName} ${type} → ${results.length}`);
    return { type, results: results.map(card) };
  }));

  app.post('/api/v1/identify', auth, express.raw({ type: () => true, limit: `${MAX_UPLOAD_MB}mb` }), handle(async (req) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fail(400, 'Send the file as the request body');
    const type = String(req.query.type || 'anime').toLowerCase() === 'manga' ? 'MANGA' : 'ANIME';
    const origin = ['Manhwa', 'Manhua'].includes(req.query.origin) ? req.query.origin : null;
    const only = String(req.query.only || '').split(',').filter((n) => ONLY.includes(n));
    const adult = !!adultMode(req);
    return queued(() => identifyFile(req.body, { type, origin, only: only.length ? only : undefined, client: req.clientName, adult }));
  }));
}

/** Al arrancar: deja en el registro qué motores y fuentes responden desde el servidor. */
function selfTest() {
  console.log(`[search] SauceNAO: ${has('SAUCENAO_KEY') ? 'sí' : 'sin clave'} · TMDB: ${has('TMDB_KEY') ? 'sí' : 'sin clave'} · Lens para: ${has('SERPAPI_KEY') ? process.env.LENS_CLIENTS ?? 'flux,whatsapp' : 'sin clave'}`);
  catalog.selfTest().catch(() => {});
  imagesearch.selfTest().catch(() => {});
}

module.exports = { register, selfTest, sniff, framesOf };
