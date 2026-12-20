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

/** Mejor enlace de video del itemStruct (sin marca de agua cuando la página lo da). */
function pickVideo(item) {
  const v = item?.video || {};
  const out = [];
  const br = Array.isArray(v.bitrateInfo) ? [...v.bitrateInfo] : [];
  const dims = (b) => {
    const a = b.PlayAddr || b.playAddr || {};
    const w = Number(a.Width || a.width || b.Width || b.width || v.width || 0);
    const h = Number(a.Height || a.height || b.Height || b.height || v.height || 0);
    return { short: w && h ? Math.min(w, h) : h || w || 0, fps: Number(b.FPS || b.fps || b.Fps || 0) || 0 };
  };
  const fpsCap = (short) => short <= 1080 ? 120 : 60;
  const valid = br.filter((b) => {
    const d = dims(b);
    return (!d.short || d.short <= 2160) && (!d.fps || !d.short || d.fps <= fpsCap(d.short));
  });
  const ranked = valid.length ? valid : br;
  ranked.sort((a, b) => {
    const x = dims(a), y = dims(b);
    return (y.short - x.short) || (y.fps - x.fps) ||
      ((Number(b.Bitrate) || 0) - (Number(a.Bitrate) || 0));
  });
  for (const b of ranked) for (const u of (b.PlayAddr?.UrlList || b.playAddr?.UrlList || b.playAddr?.urlList || [])) out.push(u);
  if (v.playAddr) out.push(v.playAddr);
  for (const u of (v.PlayAddrStruct?.UrlList || [])) out.push(u);
  if (v.downloadAddr) out.push(v.downloadAddr); // último recurso (suele traer marca)
  return [...new Set(out.filter(isHttp))];
}

function normalize(item, { cookie, url }) {
  const imgs = item.imagePost?.images;
  const images = Array.isArray(imgs) ? imgs.map((i) => i?.imageURL?.urlList?.[0] || i?.displayImage?.urlList?.[0]).filter(isHttp) : [];
  const video = images.length ? [] : pickVideo(item);
  const variants = images.length ? [] : (Array.isArray(item.video?.bitrateInfo) ? item.video.bitrateInfo : [])
    .map((b) => {
      const a = b.PlayAddr || b.playAddr || {};
      const width = Number(a.Width || a.width || b.Width || b.width || item.video?.width || 0) || null;
      const height = Number(a.Height || a.height || b.Height || b.height || item.video?.height || 0) || null;
      const fps = Number(b.FPS || b.fps || b.Fps || 0) || null;
      const urls = a.UrlList || a.urlList || [];
      return { width, height, fps, bitrate: Number(b.Bitrate || b.bitrate || 0) || null,
        codec: b.CodecType || b.codecType || b.codec || null, urls: urls.filter(isHttp) };
    })
    .filter((v) => v.urls.length)
    .sort((a, b) => ((b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)) ||
      ((b.fps || 0) - (a.fps || 0)) || ((b.bitrate || 0) - (a.bitrate || 0)));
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

async function fromPage(id, url) {
  const t0 = Date.now();
  const page = /\/@[^/]+\/(video|photo)\//.test(url) ? url.split('?')[0] : `https://www.tiktok.com/@_/video/${id}`;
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
  if (!out.video.length && !out.images.length) throw new Error('el post no trae enlaces de media');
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

module.exports = { resolve, resolveId, pickVideo, normalize, forget, _cache: cache };
