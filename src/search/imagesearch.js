'use strict';
/**
 * imagesearch.js — respaldos para reconocer una imagen cuando SauceNAO / IQDB no la encuentran.
 *
 *   1) Google Lens (por SerpApi; solo si existe SERPAPI_KEY)  → títulos de las páginas donde sale la imagen.
 *   2) AnimeTrace (gratis, sin clave)                          → nombre del personaje y de su obra.
 *
 * Ninguno es seguro al 100%, así que lo que devuelven se muestra como "posible coincidencia" y SOLO si la obra
 * se confirma en el catálogo (catalog.js), que aplica el mismo filtro de seguridad que la búsqueda por nombre.
 * Variables opcionales: SERPAPI_KEY, ANIMETRACE_MODEL · ANIMETRACE=off lo apaga.
 */
const catalog = require('./catalog');
const core = require('./charcore');

const UA = 'FluxBot/1.0';

async function json(fetchImpl, url, opts = {}, ms = 25_000) {
  const r = await fetchImpl(url, { ...opts, headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  const body = await r.json().catch(() => null);
  if (!r.ok || !body) throw new Error(`HTTP ${r.status}${body?.error ? ` ${String(body.error).slice(0, 80)}` : body?.code ? ` código ${body.code}` : ''}`);
  return body;
}

// ─── AnimeTrace ──────────────────────────────────────────────────────────────

/** Respuesta de AnimeTrace → [{ work, character, sure }] sin obras repetidas, empezando por la figura más grande. */
function parseAnimeTrace(j) {
  const area = (b) => (Array.isArray(b?.box) ? Math.abs((b.box[2] - b.box[0]) * (b.box[3] - b.box[1])) : 0);
  const boxes = [...(j?.data || [])].sort((a, b) => area(b) - area(a)).slice(0, 3);
  const out = []; const seen = new Set();
  for (let rank = 0; rank < 3; rank++) {
    for (const box of boxes) {
      const c = box.character?.[rank];
      const work = String(c?.work || '').trim();
      if (!work || seen.has(work.toLowerCase())) continue;
      seen.add(work.toLowerCase());
      out.push({ work, character: String(c.character || '').trim(), sure: rank === 0 && !box.not_confident });
    }
  }
  return out.slice(0, 4);
}

async function animeTrace(buf, { fetchImpl = fetch } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/jpeg' }), 'q.jpg');
  fd.append('is_multi', '1');
  if (process.env.ANIMETRACE_MODEL) fd.append('model', process.env.ANIMETRACE_MODEL);
  const j = await json(fetchImpl, 'https://api.animetrace.com/v1/search', { method: 'POST', body: fd });
  if (j.code !== undefined && ![0, 200, 17720].includes(Number(j.code))) throw new Error(`código ${j.code}`);
  return parseAnimeTrace(j);
}

// ─── Google Lens (SerpApi) ───────────────────────────────────────────────────

const COMIC_WORDS = /\b(manhwa\w*|manhua\w*|manga\w*|webtoons?\w*|webcomics?|chapters?|scans?|toons?|comics?|toomics|lezhin|toptoon|tappytoon|toonily)\b|\bch\.? ?\d+|만화|웹툰|漫画|漫畫/i;
const NOISE = /\b(read|reading|online|free|raw|english|espa[ñn]ol|sub espa[ñn]ol|manhwa|manhua|manga|webtoon|webcomic|comics?|official|all chapters?|latest chapters?|full)\b|\b(chapter|chap|ch|episode|ep|cap[íi]tulo|season|vol(ume)?|page|pg)\.? ?\d+(\.\d+)?\b|\b(recommendations?|recomendaci[oó]n(es)?|recommended|edits?|amv|mmv|fyp\w*|foryou\w*|shorts|spoilers?|prediksi|tittle)\b|\bon x\b|만화|웹툰|漫画|漫畫/gi;
const SITES = /\b(pinterest|reddit|facebook|instagram|tiktok|youtube|twitter|fandom|wiki(pedia)?|amazon|ebay|aliexpress|shopee|wallpapers?|asura|reaper|flame|mangadex|mangakakalot|manganato|bato|toonily|webtoons|tappytoon|tapas|lezhin|toomics)\b|\.(com|net|org|io|to|me)\b/i;

const SITE_WORD = /^(manhwa|manhua|manga|toon)\w+$|^\w+(toons?|scans?|manga|manhwa|comics?)$/i; // "ManhwaRead", "Hiperdex Scans"…

// El sitio o grupo pegado al final del nombre ("Love Quest TOPTOON", "Love Quest Scan").
const SITE_TAIL = /(\s+(toptoon|toomics|lezhin|tappytoon|newtoki|toonkor|scans?|scanlations?))+$/i;

/** De los títulos de página saca posibles nombres de obra, ordenados por cuántas veces (y qué tan arriba) aparecen. */
function titleCandidates(titles) {
  const found = new Map();
  (titles || []).slice(0, 25).forEach((raw, position) => {
    const comic = COMIC_WORDS.test(raw);
    const seen = new Set();
    for (const part of String(raw).split(/\s*[|»·•–—]\s*|\s+-\s+|:\s+/)) {
      if (SITES.test(part)) continue;
      const name = part.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(NOISE, ' ').replace(/[^\p{L}\p{N}'’!?., ]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[\s.,]+|[\s.,]+$/g, '').trim().replace(SITE_TAIL, '').replace(/^(of|from|de) (?=\S+ \S)/i, '');
      const key = core.fold(name) || name;
      if (name.length < 3 || name.length > 80 || /^\d+$/.test(name) || SITE_WORD.test(name) || name.split(' ').length > 14 || seen.has(key)) continue;
      seen.add(key);
      const c = found.get(key) || { name, count: 0, comic: false, weight: 0 };
      c.count++; c.comic ||= comic; c.weight += (comic ? 3 : 1) + Math.max(0, 10 - position) / 5;
      found.set(key, c);
    }
  });
  return [...found.values()].filter((c) => c.comic || c.count >= 2).sort((a, b) => b.weight - a.weight).slice(0, 6).map((c) => c.name);
}

const LENS_MAX = 500 * 1024;
const ffmpegBin = () => { try { return require('./videotools').FFMPEG_BIN || 'ffmpeg'; } catch { return 'ffmpeg'; } };

/** Imagen grande → JPEG reducido para Lens (JPG, PNG o WEBP; el lector se fija por sus primeros bytes). Si no se puede, null. */
async function shrink(buf) {
  const demuxer = buf[0] === 0xff && buf[1] === 0xd8 ? 'jpeg_pipe'
    : buf.toString('latin1', 1, 4) === 'PNG' ? 'png_pipe'
      : buf.toString('latin1', 8, 12) === 'WEBP' ? 'webp_pipe' : null;
  if (!demuxer) return null;
  for (const [side, q] of [[1280, 4], [900, 6], [640, 9]]) {
    const out = await new Promise((resolve) => {
      const chunks = [];
      const p = require('child_process').spawn(ffmpegBin(), ['-v', 'error', '-protocol_whitelist', 'pipe', '-f', demuxer, '-i', 'pipe:0', '-frames:v', '1',
        '-vf', `scale=w='min(${side},iw)':h='min(${side},ih)':force_original_aspect_ratio=decrease`, '-q:v', String(q), '-f', 'mjpeg', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'], timeout: 20_000, killSignal: 'SIGKILL' });
      p.stdout.on('data', (d) => chunks.push(d));
      p.stdin.on('error', () => {});
      p.on('error', () => resolve(null));
      p.on('close', (code) => resolve(code === 0 ? Buffer.concat(chunks) : null));
      p.stdin.end(buf);
    });
    if (out?.length > 100 && out.length <= LENS_MAX) return out;
  }
  return null;
}

async function lensTitles(buf, { fetchImpl = fetch, key = String(process.env.SERPAPI_KEY || '').trim() } = {}) {
  if (!key) return null;
  if (buf.length > LENS_MAX) buf = await shrink(buf);
  if (!buf) throw new Error('imagen demasiado grande para Lens');
  const fd = new FormData();
  fd.append('image', new Blob([buf], { type: 'image/jpeg' }), 'q.jpg');
  fd.append('api_key', key);
  const up = await json(fetchImpl, 'https://serpapi.com/image', { method: 'POST', body: fd });
  if (!up.image_id) throw new Error('SerpApi no aceptó la imagen');
  const j = await json(fetchImpl, `https://serpapi.com/search.json?engine=google_lens&hl=en&image_id=${encodeURIComponent(up.image_id)}&api_key=${encodeURIComponent(key)}`, {}, 40_000);
  const graph = [].concat(j.knowledge_graph || []).map((g) => g?.title);
  return [...graph, ...(j.exact_matches || []).map((m) => m.title), ...(j.visual_matches || []).map((m) => m.title)].filter(Boolean);
}

// ─── Recorte central ─────────────────────────────────────────────────────────

/** Ancho y alto de un JPEG (por su cabecera SOF), o null. */
function jpegSize(buf) {
  if (!buf || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < buf.length;) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

/**
 * Los edits verticales suelen llevar la escena en una franja 16:9 al centro (con fondo borroso y texto arriba y abajo):
 * devuelve esa franja, o null si la imagen no es vertical o casi cuadrada.
 */
async function centerBand(buf) {
  const size = jpegSize(buf);
  if (!size || size.h <= size.w * 0.8 || size.w < 160) return null;
  return new Promise((resolve) => {
    const chunks = [];
    const p = require('child_process').spawn(ffmpegBin(), ['-v', 'error', '-protocol_whitelist', 'pipe', '-f', 'jpeg_pipe', '-i', 'pipe:0', '-frames:v', '1',
      '-vf', 'crop=iw:trunc(iw*9/32)*2', '-q:v', '4', '-f', 'mjpeg', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 20_000, killSignal: 'SIGKILL' });
    p.stdout.on('data', (d) => chunks.push(d));
    p.stdin.on('error', () => {});
    p.on('error', () => resolve(null));
    p.on('close', (code) => { const out = Buffer.concat(chunks); resolve(code === 0 && out.length > 1000 ? out : null); });
    p.stdin.end(buf);
  });
}

// ─── Confirmar en el catálogo ────────────────────────────────────────────────

const plain = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** ¿Esta ficha es de verdad la obra buscada? (en letras latinas por palabras; en chino/japonés/coreano, nombre igual) */
function sameWork(name, item, loose) {
  const names = [item.title, item.english, ...(item.alt || [])].filter(Boolean);
  if (/[^\u0000-ɏ -⁯]/.test(name)) return names.some((n) => plain(n) === plain(name));
  const s = core.score(name, names);
  const words = core.fold(name).split(' ').length;
  return s >= 94 || (s >= (loose ? 62 : 76) && words >= (loose ? 2 : 3));
}

/** Se busca incluyendo +18 para saber de qué obra se trata; gate() decide qué se puede enseñar. */
async function confirm(name, { types, origin, loose, search }) {
  for (const type of types) {
    try {
      const { results } = await search(name, { type, origin: type === 'MANGA' ? origin : null, adult: true });
      const hit = results.find((r) => sameWork(name, r, loose));
      if (hit) return { ...hit, kind: type, matched: name };
    } catch (e) { console.warn('[imagen] no se pudo confirmar la obra:', e.message); }
  }
  return null;
}

const unique = (list) => { const seen = new Set(); return list.filter((x) => x && !seen.has(`${x.kind}|${plain(x.title)}`) && seen.add(`${x.kind}|${plain(x.title)}`)); };

/** Sin +18: si lo primero que saldría es +18, se avisa (restricted) en vez de enseñar otra obra en su lugar. */
function gate(matches, adult) {
  if (adult) return { matches };
  if (matches[0]?.adult) return { matches: [], restricted: true };
  return { matches: matches.filter((m) => !m.adult) };
}

/**
 * Busca una imagen en los respaldos. type: 'ANIME' | 'MANGA' (el preferido; se prueba también el otro).
 * Devuelve { matches: [ficha + { via, character }], restricted?, log: [texto] }.
 */
async function find(buf, { type = 'ANIME', origin = null, adult = false, lens = true, fetchImpl = fetch, search = catalog.search } = {}) {
  const types = [type, type === 'ANIME' ? 'MANGA' : 'ANIME'];
  const log = [];

  try {
    const titles = lens ? await lensTitles(buf, { fetchImpl }) : null;
    if (titles) {
      // Un nombre de una sola palabra solo cuenta si es el más repetido (si no, suele ser el sitio o un grupo).
      const names = titleCandidates(titles).filter((n, i) => i === 0 || n.split(' ').length > 1);
      log.push(`Lens: ${titles.length} páginas, nombres: ${names.join(' / ') || 'ninguno'}`);
      const matches = unique(await Promise.all(names.map((n) => confirm(n, { types, origin, search }))));
      if (origin) matches.sort((a, b) => (b.type === origin) - (a.type === origin)); // /manhwa: los manhwas primero
      if (matches.length) return { ...gate(matches.map((m) => ({ ...m, via: 'Google Lens' })), adult), log };
    }
  } catch (e) { log.push(`Lens: ERROR ${e.message}`); }

  if (!/^(off|false|0)$/i.test(process.env.ANIMETRACE || '')) {
    try {
      const found = await animeTrace(buf, { fetchImpl });
      log.push(`AnimeTrace: ${found.length ? found.map((f) => `${f.work} / ${f.character}${f.sure ? '' : ' (dudoso)'}`).join(', ') : 'nada'}`);
      // Solo sus respuestas seguras: cuando duda propone personajes al azar. Conoce sobre todo anime y juegos, así que
      // en /manga y /manhwa solo vale si la obra es de ese tipo.
      const matches = unique(await Promise.all(found.filter((f) => f.sure).map(async (f) => {
        const hit = await confirm(f.work, { types: type === 'MANGA' ? ['MANGA'] : types, origin, loose: true, search });
        return hit && (!origin || hit.type === origin) && { ...hit, character: f.character, via: 'AnimeTrace' };
      })));
      if (matches.length) return { ...gate(matches, adult), log };
    } catch (e) { log.push(`AnimeTrace: ERROR ${e.message}`); }
  }
  return { matches: [], log };
}

/** Estado de la clave de Lens (consulta de cuenta: gratis, no gasta búsquedas). Solo se anota cuántas quedan. */
async function lensStatus({ fetchImpl = fetch, key = process.env.SERPAPI_KEY } = {}) {
  if (!key) return 'Lens sin SERPAPI_KEY';
  try {
    const j = await json(fetchImpl, `https://serpapi.com/account.json?api_key=${encodeURIComponent(key.trim())}`, {}, 15_000);
    return `Lens con clave válida · quedan ${Number(j.total_searches_left) || 0} búsquedas`;
  } catch (e) { return `Lens ✗ (${e.message})`; }
}

/** Prueba al arrancar: deja en el registro si AnimeTrace responde desde el servidor y el estado de Lens. */
async function selfTest({ fetchImpl = fetch } = {}) {
  const lens = await lensStatus({ fetchImpl });
  try {
    const r = await fetchImpl('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '{Character(search:"Frieren"){image{large}}}' }), signal: AbortSignal.timeout(15_000) });
    const url = (await r.json()).data?.Character?.image?.large;
    const img = Buffer.from(await (await fetchImpl(url, { signal: AbortSignal.timeout(15_000) })).arrayBuffer());
    const found = await animeTrace(img, { fetchImpl });
    const hit = found[0] ? await confirm(found[0].work, { types: ['ANIME', 'MANGA'], loose: true, search: (q, o) => catalog.search(q, { ...o, fetchImpl }) }) : null;
    console.log(`[imagen] AnimeTrace responde: ${found[0] ? `${found[0].work} / ${found[0].character}` : 'sin resultados'} · confirmado: ${hit ? hit.title : 'no'} · ${lens}`);
  } catch (e) { console.log(`[imagen] AnimeTrace ✗ (${e.message}) · ${lens}`); }
}

module.exports = { find, animeTrace, lensTitles, lensStatus, parseAnimeTrace, titleCandidates, sameWork, centerBand, jpegSize, selfTest };
