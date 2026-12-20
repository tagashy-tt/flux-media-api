'use strict';
/**
 * tiktokApis.js — servicios externos de TikTok como respaldo (si yt-dlp / la página fallan).
 * Se prueban en orden: tikwm → tikwm (otro dominio) → tiklydown → los que pongas en TIKTOK_APIS
 * (plantillas separadas por coma, con {url}, p. ej. https://mi-api.com/dl?u={url}). El primero que dé algo, gana.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const IMAGE = /\.(jpe?g|png|webp|heic|avif)(\?|~|$)/i;
const isHttp = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
const abs = (u, host) => (typeof u === 'string' && u.startsWith('/') ? `https://${host}${u}` : u);

/** Cualquier JSON → { video: [urls, mejores primero], images, music, meta } leyendo nombres de campo habituales. */
function scan(json) {
  const out = { video: [], images: [], music: null, meta: {} };
  const seen = new Set();
  const walk = (node, key, depth) => {
    if (depth > 6 || node == null) return;
    if (typeof node === 'string') {
      if (!isHttp(node) || seen.has(node)) return;
      seen.add(node);
      const k = String(key || '').toLowerCase();
      if (/music|audio|sound/.test(k) || /\.(mp3|m4a)(\?|$)/i.test(node)) { out.music ||= node; return; }
      if (IMAGE.test(node.split('?')[0]) || /cover|avatar|thumb|origin_cover|dynamic/.test(k)) { if (/image|photo|slide/.test(k)) out.images.push(node); return; }
      if (/(^|_)(hd|hdplay|nowm|nowatermark|no_watermark|play|video|url|download|mp4)/.test(k) || /\.mp4|mime_type=video|\/video\//i.test(node)) out.video.push({ url: node, hd: /hd|nowm|nowatermark|no_watermark/.test(k), wm: /(^|_)(wm|watermark|wmplay)/.test(k) && !/nowatermark|no_watermark/.test(k) });
      return;
    }
    if (Array.isArray(node)) {
      if (/image|photo|slide/i.test(String(key || ''))) for (const x of node) { const u = typeof x === 'string' ? x : x?.url || x?.imageURL?.urlList?.[0] || x?.urlList?.[0]; if (isHttp(u)) out.images.push(u); }
      for (const x of node) walk(x, key, depth + 1);
      return;
    }
    if (typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, k, depth + 1);
  };
  walk(json, '', 0);
  const root = json?.data || json?.result || json || {};
  out.meta = { title: root.title || root.desc || root.description || null, author: root.author?.unique_id || root.author?.uniqueId || root.author?.username || root.author || null, duration: Number(root.duration) || null, cover: root.cover || root.origin_cover || null, id: root.id || root.aweme_id || null };
  out.video = [...new Set(out.video.sort((a, b) => (Number(b.hd) - Number(a.hd)) || (Number(a.wm) - Number(b.wm))).map((v) => v.url))];
  out.images = [...new Set(out.images)];
  return out;
}

function parseTikwm(j, host) {
  if (!j || j.code !== 0 || !j.data) throw new Error(String(j?.msg || `code ${j?.code}`).slice(0, 80));
  const d = j.data;
  // HD primero; conservar enlaces alternativos para fallback, sin degradar el primero elegido.
  const video = [...new Set([abs(d.hdplay, host), abs(d.play, host)].filter(isHttp))];
  const images = (Array.isArray(d.images) ? d.images : []).map((x) => (typeof x === 'string' ? x : x?.url)).filter(isHttp);
  if (!video.length && !images.length) throw new Error('sin enlaces');
  const pick = (v) => { if (typeof v === 'string') return isHttp(abs(v, host)) ? abs(v, host) : null; if (Array.isArray(v)) return v.map(pick).find(Boolean) || null; if (v && typeof v === 'object') for (const x of Object.values(v)) { const u = pick(x); if (u) return u; } return null; };
  // `live_images`: un clip por foto (misma posición que `images`; vacío si la foto es normal) = live photos
  const live = Array.isArray(d.live_images) ? d.live_images.map(pick) : [];
  while (live.length < images.length) live.push(null);
  return { video: [...new Set(video)], images, live: live.slice(0, images.length), music: isHttp(abs(d.music, host)) ? abs(d.music, host) : (d.music_info?.play || null), meta: { title: d.title || null, author: d.author?.unique_id || null, duration: Number(d.duration) || null, cover: d.cover || null, id: d.id || null } };
}

async function getJson(url, ms = 15_000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function providers() {
  const enc = encodeURIComponent;
  const list = [
    { name: 'tikwm', run: async (u) => { let j = await getJson(`https://www.tikwm.com/api/?url=${enc(u)}&hd=1`); if (j?.code !== 0 && /limit/i.test(String(j?.msg))) { await sleep(1200); j = await getJson(`https://www.tikwm.com/api/?url=${enc(u)}&hd=1`); } return parseTikwm(j, 'www.tikwm.com'); } },
    { name: 'tikwm-alt', run: async (u) => parseTikwm(await getJson(`https://tikwm.com/api/?url=${enc(u)}&hd=1`), 'tikwm.com') },
    { name: 'tiklydown', run: async (u) => { const r = scan(await getJson(`https://api.tiklydown.eu.org/api/download/v3?url=${enc(u)}`)); if (!r.video.length && !r.images.length) throw new Error('sin enlaces'); return r; } },
  ];
  String(process.env.TIKTOK_APIS || '').split(',').map((s) => s.trim()).filter((s) => /^https?:\/\/.*\{url\}/.test(s)).forEach((tpl, i) => {
    list.push({ name: `custom-${i + 1}`, run: async (u) => { const r = scan(await getJson(tpl.replace('{url}', enc(u)))); if (!r.video.length && !r.images.length) throw new Error('sin enlaces'); return r; } });
  });
  return list;
}

/** → { via, video, images, music, meta } del primer servicio que responda; lanza con el motivo de cada uno si todos fallan. */
async function resolve(url) {
  const errors = [];
  for (const p of providers()) {
    try { const r = await p.run(url); console.log(`[tiktok-apis] ${p.name} OK: ${r.video.length} video, ${r.images.length} fotos`); return { via: p.name, ...r }; }
    catch (e) { errors.push(`${p.name}: ${String(e.message).slice(0, 90)}`); }
  }
  throw new Error(`TikTok APIs failed. ${errors.join(' | ')}`);
}

module.exports = { resolve, scan, parseTikwm, providers };
