'use strict';
/**
 * webMedia.js — videos de CUALQUIER página (lo que ve Chrome): archivos directos, <video>/<source>, og:video, HLS (.m3u8) y DASH.
 *
 * Como la API ahora acepta cualquier dirección, TODA petición pasa antes por assertPublicUrl: no se permiten direcciones
 * internas (localhost, redes privadas, metadatos de la nube), ni siguiendo redirecciones. WEB_ALLOW_PRIVATE=true lo desactiva (solo pruebas).
 */
const dns = require('dns').promises;
const net = require('net');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_HTML = 3 * 1024 * 1024;

// ── Direcciones permitidas ──────────────────────────────────────────────────
function privateV4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
}
function privateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return privateV4(ip);
  if (v === 6) {
    const x = ip.toLowerCase();
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return privateV4(mapped[1]);
    return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff');
  }
  return true;
}
async function assertPublicUrl(raw) {
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only HTTP(S) URLs are supported');
  if (process.env.WEB_ALLOW_PRIVATE === 'true') return u.toString();
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || /\.(local|localhost|internal|lan|home|corp)$/.test(host) || !host.includes('.') && !net.isIP(host)) throw new Error('That address is not public');
  if (net.isIP(host)) { if (privateIp(host)) throw new Error('That address is not public'); return u.toString(); }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch { throw new Error('The site could not be resolved'); }
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('That address is not public');
  return u.toString();
}

// ── Buscar medios en el HTML ────────────────────────────────────────────────
const decode = (s) => String(s).replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/\\u0026/gi, '&');
const MEDIA_EXT = /\.(mp4|m4v|mov|webm|mkv|m3u8|mpd|mp3|m4a|aac|ogg|opus|wav)(\?|#|$)/i;
const kindOf = (u) => {
  const p = u.split('?')[0].toLowerCase();
  if (/\.m3u8$/.test(p)) return 'hls';
  if (/\.mpd$/.test(p)) return 'dash';
  if (/\.(mp3|m4a|aac|ogg|opus|wav)$/.test(p)) return 'audio';
  return 'video';
};
const abs = (u, base) => { try { const x = new URL(decode(u).trim(), base); return /^https?:$/.test(x.protocol) ? x.toString() : null; } catch { return null; } };

/** HTML → [{ url, kind: video|hls|dash|audio, source }] sin repetidos, lo más probable primero. */
function findMediaUrls(html, base) {
  const found = []; const seen = new Set();
  const add = (raw, source) => { const u = raw && abs(raw, base); if (u && !seen.has(u) && MEDIA_EXT.test(u.split('#')[0])) { seen.add(u); found.push({ url: u, kind: kindOf(u), source }); } };
  const addAny = (raw, source) => { const u = raw && abs(raw, base); if (u && !seen.has(u)) { seen.add(u); found.push({ url: u, kind: kindOf(u), source }); } };
  const meta = (names) => { for (const n of names) { const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]*content=["']([^"']+)["']`, 'i')) || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${n}["']`, 'i')); if (m) return m[1]; } return null; };
  for (const n of ['og:video:secure_url', 'og:video:url', 'og:video', 'twitter:player:stream']) { const v = meta([n]); if (v) addAny(v, n); }
  for (const m of html.matchAll(/<video\b[^>]*\bsrc=["']([^"']+)["']/gi)) addAny(m[1], 'video');
  for (const m of html.matchAll(/<source\b[^>]*\bsrc=["']([^"']+)["']/gi)) addAny(m[1], 'source');
  for (const m of html.matchAll(/"contentUrl"\s*:\s*"([^"]+)"/gi)) addAny(m[1], 'json-ld');
  for (const m of html.matchAll(/<link[^>]+rel=["']preload["'][^>]+as=["']video["'][^>]*href=["']([^"']+)["']/gi)) addAny(m[1], 'preload');
  for (const m of decode(html).matchAll(/https?:\/\/[^\s"'<>\\)]+?\.(?:mp4|m4v|webm|m3u8|mpd|mp3|m4a)(?:\?[^\s"'<>\\)]*)?/gi)) add(m[0], 'script');
  const rank = { 'og:video:secure_url': 0, 'og:video:url': 0, 'og:video': 0, video: 1, source: 1, 'json-ld': 2, 'twitter:player:stream': 2, preload: 2, script: 3 };
  const kr = { video: 0, hls: 1, dash: 2, audio: 3 };
  return found.sort((a, b) => (rank[a.source] - rank[b.source]) || (kr[a.kind] - kr[b.kind]));
}
const titleOf = (html) => { const m = html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i) || html.match(/<title[^>]*>([^<]{1,200})<\/title>/i); return m ? decode(m[1]).trim() : null; };
const thumbOf = (html, base) => { const m = html.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i); return m ? abs(m[1], base) : null; };

/** Desempaqueta el JavaScript "packed" (eval(function(p,a,c,k,e,d)…)) que usan muchos reproductores incrustados para esconder el .m3u8/.mp4. */
function unpackPacked(html) {
  const out = [];
  for (const m of String(html).matchAll(/eval\(function\(p,a,c,k,e,d\)\{.*?\}\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/gs)) {
    try {
      const a = +m[2]; let c = +m[3]; const k = m[4].split('|');
      const p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
      const e = (n) => (n < a ? '' : e(Math.floor(n / a))) + ((n %= a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
      const d = {}; while (c--) d[e(c)] = k[c] || e(c);
      out.push(p.replace(/\b\w+\b/g, (w) => d[w] || w));
    } catch { /* paquete raro: se ignora */ }
  }
  return out.join('\n');
}
/** Reproductores incrustados de la página: <iframe src|data-src>. */
function findIframes(html, base) {
  const out = []; const seen = new Set();
  for (const m of String(html).matchAll(/<iframe\b[^>]*?\b(?:data-lazy-src|data-src|src)=["']([^"']+)["']/gi)) {
    const u = abs(m[1], base); if (u && !seen.has(u) && !/^(about:|javascript:)/i.test(m[1]) && !/(google|facebook|doubleclick|twitter)\.[a-z.]+\//i.test(u)) { seen.add(u); out.push(u); }
  }
  return out;
}

/** Baja la página siguiendo redirecciones a mano (cada salto se valida) → { html, url }. */
async function fetchPage(url, { referer, maxRedirects = 5 } = {}) {
  let current = await assertPublicUrl(url);
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(current, { redirect: 'manual', headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/xhtml+xml,*/*', ...(referer ? { Referer: referer } : {}) }, signal: AbortSignal.timeout(20_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { current = await assertPublicUrl(new URL(res.headers.get('location'), current).toString()); continue; }
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (/^(video|audio)\//.test(type) || /mpegurl|dash\+xml/.test(type)) return { html: '', url: current, direct: true, type };
    const reader = res.body.getReader(); let size = 0; const chunks = [];
    while (size < MAX_HTML) { const { done, value } = await reader.read(); if (done) break; size += value.length; chunks.push(Buffer.from(value)); }
    reader.cancel().catch(() => {});
    return { html: Buffer.concat(chunks).toString('utf8'), url: current, status: res.status };
  }
  throw new Error('Too many redirects');
}

/** → { url, title, thumbnail, candidates, iframes, mediaPage } (candidates vacío si la página no muestra ningún video).
 *  Si la página no trae el video, entra en sus reproductores incrustados (iframes, hasta 2 niveles) y en el JS empaquetado. */
async function scrape(url, opts = {}) {
  const page = await fetchPage(url, opts);
  if (page.direct) return { url: page.url, title: null, thumbnail: null, iframes: [], mediaPage: page.url, candidates: [{ url: page.url, kind: /mpegurl/.test(page.type) ? 'hls' : /dash/.test(page.type) ? 'dash' : /^audio/.test(page.type) ? 'audio' : 'video', source: 'direct' }] };
  const html = page.html + '\n' + unpackPacked(page.html);
  let candidates = findMediaUrls(html, page.url);
  const iframes = findIframes(html, page.url);
  let mediaPage = page.url;
  const depth = opts.depth || 0;
  if (!candidates.length && depth < 2) {
    for (const f of iframes.slice(0, 5)) {
      try {
        const sub = await scrape(f, { referer: page.url, depth: depth + 1 });
        if (sub.candidates.length) { candidates = sub.candidates; mediaPage = sub.mediaPage || f; break; }
      } catch { /* siguiente reproductor */ }
    }
  }
  return { url: page.url, title: titleOf(page.html), thumbnail: thumbOf(page.html, page.url), candidates, iframes, mediaPage, status: page.status, blocked: page.status >= 400 || /cf-chl|challenge-platform|Just a moment|cf_chl_opt/i.test(page.html.slice(0, 20000)) };
}

module.exports = { assertPublicUrl, privateIp, findMediaUrls, unpackPacked, findIframes, scrape, fetchPage, kindOf, MEDIA_EXT, UA };
