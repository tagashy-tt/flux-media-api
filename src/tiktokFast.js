'use strict';
/**
 * tiktokFast.js — extractor propio de TikTok, pensado para responder en <1 s (tikwm tarda ~3 s).
 *
 * Cómo: lee directamente la página pública del post (datos __UNIVERSAL_DATA_FOR_REHYDRATION__), sin pasar por terceros ni por yt-dlp.
 *   1. Resuelve enlaces cortos (vm./vt./tiktok.com/t/) leyendo solo la cabecera Location (sin descargar la página).
 *   2. Pide la página y saca video sin marca de agua (mejor bitrate), fotos/slideshows, música, autor y estadísticas.
 *   3. Guarda las cookies de la página: el CDN las exige para bajar el archivo (se reenvían al descargar).
 *   4. Caché en RAM (TTL 8 min) y peticiones repetidas simultáneas comparten la misma consulta.
 *   5. Calidad: primero se usa la página oficial; solo si falla se consultan servicios externos.
 */
const { itemFromHtml } = require('./tiktokPost');
const tiktokCore = require('./tiktokCore');

const UA = process.env.TIKTOK_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TTL_MS = Number(process.env.TIKTOK_CACHE_SEC || 480) * 1000;
const cache = new Map();    // id → { t, data }
const inflight = new Map(); // id → Promise

const isHttp = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
const idIn = (u) => (String(u).match(/\/(?:video|photo)\/(\d{8,})/) || [])[1] || null;

/** Enlace cualquiera → id numérico del post. Los enlaces cortos se siguen a mano (solo cabeceras). */
async function resolveId(url) {
  let cur = String(url).trim();
  for (let hop = 0; hop < 4; hop += 1) {
    const id = idIn(cur); if (id) return { id, url: cur };
    if (!/^https?:\/\/([a-z0-9-]+\.)?tiktok\.com\//i.test(cur)) break;
    const r = await fetch(cur, { redirect: 'manual', headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(6000) });
    const loc = r.headers.get('location');
    if (!loc) { // sin redirección: a veces el id viene en la propia página
      const m = String(await r.text().catch(() => '')).match(/\/(?:video|photo)\/(\d{8,})/);
      if (m) return { id: m[1], url: cur };
      break;
    }
    cur = new URL(loc, cur).toString();
  }
  throw new Error('no se pudo sacar el id del enlace de TikTok');
}

const cookieHeader = (res) => {
  try { return (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter(Boolean).join('; '); } catch { return ''; }
};

/** Variantes oficiales ordenadas por resolución, FPS y bitrate. Conserva metadatos junto a cada URL. */
function pickVideoCandidates(item) {
  // Candidate extraction and ordering are owned by FLUX TIKTOK CORE.
  return tiktokCore.rankCandidates(tiktokCore.candidates(item));
}

function pickVideo(item) { return pickVideoCandidates(item).map((x) => x.url); }

function normalize(item, { cookie, url }) {
  const imgs = item.imagePost?.images;
  const images = Array.isArray(imgs) ? imgs.map((i) => i?.imageURL?.urlList?.[0] || i?.displayImage?.urlList?.[0]).filter(isHttp) : [];
  const video = images.length ? [] : pickVideo(item);
  const variants = images.length ? [] : (() => {
    const grouped = new Map();
    for (const candidate of pickVideoCandidates(item)) {
      const key = [candidate.width, candidate.height, candidate.fps, candidate.bitrate, candidate.codec].join(':');
      if (!grouped.has(key)) grouped.set(key, { width: candidate.width, height: candidate.height, fps: candidate.fps, bitrate: candidate.bitrate, codec: candidate.codec, urls: [] });
      grouped.get(key).urls.push(candidate.url);
    }
    return [...grouped.values()];
  })();
  return {
    via: 'flux-tiktok',
    id: item.id || idIn(url),
    title: item.desc || '',
    author: item.author?.uniqueId || '',
    nickname: item.author?.nickname || '',
    duration: Number(item.video?.duration) || null,
    cover: item.video?.originCover || item.video?.cover || item.video?.dynamicCover || images[0] || null,
    video, variants, images,
    music: item.music?.playUrl || null,
    musicTitle: item.music?.title || '',
    stats: { plays: item.stats?.playCount ?? null, likes: item.stats?.diggCount ?? null, comments: item.stats?.commentCount ?? null, shares: item.stats?.shareCount ?? null },
    created: Number(item.createTime) || null,
    headers: { Cookie: cookie || '', Referer: 'https://www.tiktok.com/' },
  };
}

/** API web de escritorio (/api/item/detail): mismo formato de itemStruct que la página; puede traer variantes extra. Nunca lanza. TIKTOK_WEBAPI=0 la apaga. */
async function webApiVariants(id, ms = Number(process.env.TIKTOK_WEBAPI_MS || 2500)) {
  if (process.env.TIKTOK_WEBAPI === '0') return [];
  try {
    const res = await fetch(`https://www.tiktok.com/api/item/detail/?aid=1988&app_name=tiktok_web&device_platform=web_pc&itemId=${id}`, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Referer: `https://www.tiktok.com/@_/video/${id}` }, signal: AbortSignal.timeout(ms) });
    if (!res.ok) { console.log(`[tiktok-webapi] HTTP ${res.status}`); return []; }
    const item = (await res.json())?.itemInfo?.itemStruct;
    return variantsOf(item, 'web-api');
  } catch (e) { console.log(`[tiktok-webapi] ${String(e.message).slice(0, 80)}`); return []; }
}

/** tikwm (hdplay) como candidato extra verificado por ffprobe: nunca sustituye a una variante nativa mejor. TIKTOK_TIKWM_EXTRA=0 lo apaga. */
async function tikwmVariants(url, ms = Number(process.env.TIKTOK_TIKWM_MS || 4000)) {
  if (process.env.TIKTOK_TIKWM_EXTRA === '0') return [];
  try {
    const res = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
    const j = await res.json().catch(() => null);
    const d = j?.code === 0 ? j.data : null;
    if (!d) { console.log(`[tiktok-tikwm] sin datos (HTTP ${res.status}${j?.msg ? ' ' + String(j.msg).slice(0, 40) : ''})`); return []; }
    const abs = (u) => (typeof u === 'string' && u.startsWith('/') ? `https://www.tikwm.com${u}` : u);
    const hd = abs(d.hdplay);
    console.log(`[tiktok-tikwm] hdplay=${isHttp(hd) ? 'sí' : 'no'} hd_size=${d.hd_size ?? '?'} size=${d.size ?? '?'} play=${isHttp(abs(d.play)) ? 'sí' : 'no'}`);
    return isHttp(hd) ? [{ width: null, height: null, fps: null, bitrate: null, codec: null, source: 'tikwm-hd', urls: [hd] }] : [];
  } catch (e) { console.log(`[tiktok-tikwm] ${String(e.message).slice(0, 80)}`); return []; }
}

function variantsOf(item, source) {
  if (!item || item.imagePost) return [];
  const g = new Map();
  for (const c of pickVideoCandidates(item)) {
    const k = [c.width, c.height, c.fps, c.bitrate, c.codec].join(':');
    if (!g.has(k)) g.set(k, { width: c.width, height: c.height, fps: c.fps, bitrate: c.bitrate, codec: c.codec, source, urls: [] });
    g.get(k).urls.push(c.url);
  }
  return [...g.values()];
}

async function fromPage(id, url) {
  const t0 = Date.now();
  const page = /\/@[^/]+\/(video|photo)\//.test(url) ? url.split('?')[0] : `https://www.tiktok.com/@_/video/${id}`;
  const extra = Promise.all([require('./tiktokOriginal').extraVariants(id), webApiVariants(id), tikwmVariants(url)]).then((a) => a.flat()); // en paralelo con la página; nunca lanza
  const res = await fetch(page, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/xhtml+xml', 'Accept-Encoding': 'gzip, deflate, br' },
    redirect: 'follow', signal: AbortSignal.timeout(8000),
  });
  const ttfb = Date.now() - t0;
  // Se lee en streaming y se corta en cuanto llega el bloque de datos (no hace falta bajar toda la página).
  let html = '';
  if (res.body?.getReader) {
    const reader = res.body.getReader(); const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      html += dec.decode(value, { stream: true });
      const k = html.indexOf('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      if (k >= 0 && html.indexOf('</script>', k) >= 0) { reader.cancel().catch(() => {}); break; }
    }
  } else html = await res.text();
  const item = itemFromHtml(html);
  console.log(`[tiktok-fast] página ${Date.now() - t0} ms (respuesta ${ttfb} ms, ${Math.round(html.length / 1024)} KB, HTTP ${res.status})${item ? '' : ' · sin datos'}`);
  if (!item) throw new Error(`la página no trae datos (HTTP ${res.status})`);
  const out = normalize(item, { cookie: cookieHeader(res), url: res.url || page });
  // Accept a direct original CDN URL only if the public response already exposes it.
  // CDN path tokens are opaque and are never synthesized.
  const originalResolver = require('./tiktokOriginalResolver');
  const originalUrl = originalResolver.extractOriginalUrl(html, id);
  if (originalUrl && !out.video.includes(originalUrl)) {
    out.video.unshift(originalUrl);
    out.variants.unshift(originalResolver.toVariant(originalUrl));
    console.log('[tiktok-original-resolver] direct original CDN candidate found');
  }
  if (!out.video.length && !out.images.length) throw new Error('el post no trae enlaces de media');
  if (!out.images.length) {
    // Variantes de la API móvil (download_addr / bit_rate): se suman tras las de la página; el descargador elige por ffprobe.
    const more = await extra;
    const known = new Set(out.video);
    let added = 0;
    for (const v of more) {
      const urls = v.urls.filter((u) => !known.has(u)); if (!urls.length) continue;
      out.variants.push({ ...v, urls }); added += 1;
      for (const u of urls) { known.add(u); out.video.push(u); }
    }
    console.log(`[tiktok-fast] variantes: página=${out.variants.length - added} extra(móvil+web-api)=${added}`);
    console.log('[tiktok-fast] lista: ' + out.variants.map((v) => `${v.width || '?'}x${v.height || '?'}@${v.fps || '?'} ${v.codec || ''} ${v.bitrate ? Math.round(v.bitrate / 1000) + 'kbps' : ''} ${v.source || ''}`.replace(/ +/g, ' ').trim()).join(' | '));
  } else extra.catch(() => {});
  return out;
}

/** Respaldo: los servicios externos de tiktokApis.js con el mismo formato de salida. */
async function fromApis(url) {
  const r = await require('./tiktokApis').resolve(url);
  return {
    via: r.via, id: r.meta?.id || idIn(url), title: r.meta?.title || '', author: r.meta?.author || '', nickname: '', duration: null,
    cover: r.meta?.cover || r.images?.[0] || null, video: r.video || [], images: r.images || [], music: r.music || null, musicTitle: '',
    stats: {}, created: null, headers: { Referer: 'https://www.tiktok.com/' },
  };
}

async function race(id, url) {
  // No competir contra proveedores externos: suelen responder antes ofreciendo una copia
  // de menor bitrate. La página oficial tiene prioridad; terceros solo son fallback real.
  try {
    return await fromPage(id, url);
  } catch (pageError) {
    console.warn(`[tiktok-fast] página oficial falló; probando respaldo: ${String(pageError.message).slice(0, 140)}`);
    try { return await fromApis(url); }
    catch (apiError) { throw new Error(`${pageError.message} | ${apiError.message}`); }
  }
}

/** → { via, id, title, author, video[], images[], music, cover, stats, headers } (cacheado). */
async function resolve(url) {
  const { id, url: full } = await resolveId(url);
  const hit = cache.get(id);
  if (hit && Date.now() - hit.t < TTL_MS) return { ...hit.data, cached: true };
  if (inflight.has(id)) return inflight.get(id);
  const p = race(id, full).then((data) => {
    cache.set(id, { t: Date.now(), data });
    if (cache.size > 400) cache.delete(cache.keys().next().value);
    return data;
  }).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

const forget = (url) => { const id = idIn(url); if (id) cache.delete(id); };

module.exports = { tikwmVariants, variantsOf, webApiVariants, resolve, resolveId, pickVideo, pickVideoCandidates, normalize, forget, _cache: cache };
