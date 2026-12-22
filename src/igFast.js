'use strict';
/**
 * igFast.js — extractor propio de Instagram (sin yt-dlp ni gallery-dl).
 *   1. Con sesión (cookies): API interna /api/v1/media/{id}/info/ (la misma que usa la app): video HD, fotos, álbumes, reels.
 *   2. Sin sesión: consulta GraphQL pública (xdt_shortcode_media) — puede fallar si Instagram rota el doc_id (IG_DOC_ID).
 * Si ambas fallan, el servidor sigue con yt-dlp / gallery-dl como respaldo. Caché de 10 min en server.js.
 */
const fs = require('fs');

const APP_ID = '936619743392459';
const UA_APP = process.env.IG_APP_UA || 'Instagram 361.0.0.35.82 Android (33/13; 420dpi; 1080x2400; samsung; SM-S918B; dm3q; qcom; en_US; 674675155)';
const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DOC_ID = process.env.IG_DOC_ID || '8845758582119845';
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function shortcodeOf(url) {
  return (new URL(url).pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i) || [])[1] || null;
}
function mediaId(code) {
  let id = 0n;
  for (const ch of code.slice(0, 11)) { const i = ALPHA.indexOf(ch); if (i < 0) throw new Error('shortcode inválido'); id = id * 64n + BigInt(i); }
  return id.toString();
}
/** cookies.txt (Netscape) → cabecera Cookie + csrftoken. */
function cookieHeader(file) {
  const out = []; let csrf = '';
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const f = line.replace(/^#HttpOnly_/, '').split('\t');
    if (f.length < 7 || line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
    if (!/instagram\.com$/i.test(f[0])) continue;
    out.push(`${f[5]}=${f[6].trim()}`); if (f[5] === 'csrftoken') csrf = f[6].trim();
  }
  if (!out.some(c => c.startsWith('sessionid='))) throw new Error('cookies sin sessionid');
  return { cookie: out.join('; '), csrf };
}

const best = (arr) => (arr || []).filter(x => x?.url).sort((a, b) => (b.width * b.height || 0) - (a.width * a.height || 0))[0];
function ext(u) { return (new URL(u).pathname.match(/\.([a-z0-9]{2,4})$/i) || [])[1]?.toLowerCase() || null; }

/** Manifiesto DASH de Instagram → mejor video (H.264) y mejor audio por separado: así se obtiene el 1080p original, que el mp4 progresivo (720p) no trae. */
function parseDash(xml) {
  if (!xml || typeof xml !== 'string') return null;
  const dec = (u) => u.replace(/&amp;/g, '&').replace(/&#38;/g, '&').trim();
  const reps = [];
  for (const set of xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi)) {
    const isAudio = /contentType="audio"|mimeType="audio/i.test(set[1]);
    for (const r of set[2].matchAll(/<Representation\b([^>]*)>[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/gi)) {
      const at = (k) => (r[1].match(new RegExp(`\\b${k}="([^"]*)"`, 'i')) || [])[1];
      reps.push({ audio: isAudio, url: dec(r[2]), width: +at('width') || 0, height: +at('height') || 0, bw: +at('bandwidth') || 0, codecs: at('codecs') || '' });
    }
  }
  const vids = reps.filter(r => !r.audio && r.url);
  const isH = (r) => (/avc1|h264/i.test(r.codecs) ? 1 : 0);
  const video = [...vids].sort((a, b) => (b.height * b.width - a.height * a.width) || (isH(b) - isH(a)) || (b.bw - a.bw))[0]; // la mayor resolución (aunque sea VP9); H.264 gana los empates
  const audio = reps.filter(r => r.audio && r.url).sort((a, b) => b.bw - a.bw)[0];
  if (process.env.IG_DEBUG !== 'off') console.log('[igFast] manifiesto: ' + reps.map(r => (r.audio ? 'a' : 'v') + (r.width ? r.width + 'x' + r.height : '') + '/' + (r.codecs || '?').slice(0, 5)).join(' '));
  return video ? { video: video.url, audio: audio?.url || null, width: video.width, height: video.height } : null;
}

/** Un nodo (API interna o GraphQL) → lista de {kind,url,width,height,duration}. */
function itemsFrom(node) {
  const out = [];
  const one = (n) => {
    const v = n.video_versions ? best(n.video_versions)?.url : (n.is_video ? n.video_url : null);
    if (v) {
      const dash = parseDash(n.video_dash_manifest);
      if (process.env.IG_DEBUG !== 'off') console.log(`[igFast] versiones=${(n.video_versions || []).map(x => x.width + 'x' + x.height).join(',') || '-'} · original=${n.original_width}x${n.original_height} · manifiesto=${n.video_dash_manifest ? n.video_dash_manifest.length + 'B' : 'no'} · dash=${dash ? dash.width + 'x' + dash.height + (dash.audio ? '+audio' : ' sin audio') : 'no'}`);
      const hq = dash && dash.audio && dash.height >= (best(n.video_versions)?.height || 0) ? dash : null; // usar DASH también a igual resolución: suele ofrecer mayor bitrate
      out.push({ kind: 'video', url: v, ext: ext(v) || 'mp4', width: best(n.video_versions)?.width || n.original_width || n.dimensions?.width, height: best(n.video_versions)?.height || n.original_height || n.dimensions?.height, duration: n.video_duration || undefined, thumbnail: best(n.image_versions2?.candidates)?.url || n.display_url, dash: hq || undefined });
      return;
    }
    const p = best(n.image_versions2?.candidates)?.url || n.display_url;
    if (p) out.push({ kind: 'photo', url: p, ext: ext(p) || 'jpg', width: n.original_width || n.dimensions?.width, height: n.original_height || n.dimensions?.height });
  };
  const kids = node.carousel_media || node.edge_sidecar_to_children?.edges?.map(e => e.node);
  if (kids?.length) kids.forEach(one); else one(node);
  return out;
}
function metaOf(node) {
  const cap = node.caption?.text || node.edge_media_to_caption?.edges?.[0]?.node?.text || null;
  return { title: cap ? cap.slice(0, 200) : null, uploader: node.user?.username || node.owner?.username || null, description: cap };
}

/** Motivo que da Instagram cuando no hay items (sin cookies ni tokens). */
const why = (j) => { const m = j && (j.message || j.status || (j.require_login ? 'require_login' : '')); return m ? ` (${String(m).slice(0, 80)}${j.checkpoint_url || j.challenge ? ' · checkpoint' : ''})` : ` (claves: ${Object.keys(j || {}).slice(0, 6).join(',') || 'vacío'})`; };

async function viaApp(code, ck) {
  const id = mediaId(code);
  const r = await fetch(`https://i.instagram.com/api/v1/media/${id}/info/`, {
    headers: { 'User-Agent': UA_APP, 'X-IG-App-ID': APP_ID, 'X-CSRFToken': ck.csrf, Cookie: ck.cookie, 'Accept-Language': 'en-US', 'X-IG-Capabilities': '3brTvx0=', 'X-IG-Connection-Type': 'WIFI', 'X-IG-Bandwidth-Speed-KBPS': '12000.000', 'X-IG-Bandwidth-TotalBytes-B': '9000000', 'X-IG-Bandwidth-TotalTime-MS': '800', 'X-IG-App-Locale': 'en_US', 'X-IG-Device-Locale': 'en_US' },
    signal: AbortSignal.timeout(12000)
  });
  if (r.status === 401 || r.status === 403) throw new Error(`ig-api ${r.status} (sesión inválida o bloqueada)`);
  if (!r.ok) throw new Error(`ig-api HTTP ${r.status}`);
  const j = await r.json().catch(() => ({}));
  const node = j.items?.[0];
  if (!node) throw new Error('ig-api sin items' + why(j));
  const items = itemsFrom(node);
  if (!items.length) throw new Error('ig-api sin medios');
  items.meta = metaOf(node);
  return items;
}

/** Endpoint de la web con sesión (el que usa yt-dlp): su manifiesto DASH trae el 1080p (VP9) que la API de la app no ofrece. */
async function viaWeb(code, ck) {
  const id = mediaId(code);
  const r = await fetch(`https://www.instagram.com/api/v1/media/${id}/info/`, {
    headers: { 'User-Agent': UA_WEB, 'X-IG-App-ID': APP_ID, 'X-CSRFToken': ck.csrf, 'X-Requested-With': 'XMLHttpRequest', Cookie: ck.cookie, Referer: `https://www.instagram.com/p/${code}/`, 'Accept-Language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`ig-web HTTP ${r.status}`);
  const j = await r.json().catch(() => ({}));
  const node = j.items?.[0];
  if (!node) throw new Error('ig-web sin items' + why(j));
  const items = itemsFrom(node);
  if (!items.length) throw new Error('ig-web sin medios');
  items.meta = metaOf(node);
  return items;
}

async function viaGraphql(code) {
  const body = new URLSearchParams({ variables: JSON.stringify({ shortcode: code, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null }), doc_id: DOC_ID, lsd: 'AVqbxe3J_YA' });
  const r = await fetch('https://www.instagram.com/graphql/query', {
    method: 'POST', body,
    headers: { 'User-Agent': UA_WEB, 'X-IG-App-ID': APP_ID, 'X-FB-LSD': 'AVqbxe3J_YA', 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin', Referer: `https://www.instagram.com/p/${code}/` },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`ig-graphql HTTP ${r.status}`);
  const j = await r.json();
  const node = j.data?.xdt_shortcode_media;
  if (!node) throw new Error('ig-graphql sin datos (¿doc_id rotado o bloqueado?)');
  const items = itemsFrom(node);
  if (!items.length) throw new Error('ig-graphql sin medios');
  items.meta = metaOf(node);
  return items;
}

/** Página embed pública: trae contextJSON con shortcode_media (video_url/display_url/carrusel) sin sesión. */
function nodeFromEmbed(html) {
  const k = html.indexOf('"contextJSON":"');
  if (k < 0) return null;
  let i = k + 15; let esc = false; const start = i;
  for (; i < html.length; i++) { const c = html[i]; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') break; }
  try {
    const ctx = JSON.parse(JSON.parse('"' + html.slice(start, i) + '"'));
    return ctx.gql_data?.shortcode_media || ctx.shortcode_media || null;
  } catch { return null; }
}

async function viaEmbed(code) {
  let last = 'sin datos';
  for (const page of [`https://www.instagram.com/p/${code}/embed/captioned/`, `https://www.instagram.com/reel/${code}/embed/captioned/`]) {
    try {
      const r = await fetch(page, { headers: { 'User-Agent': UA_WEB, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) { last = `HTTP ${r.status}`; continue; }
      const node = nodeFromEmbed(await r.text());
      if (!node) { last = 'sin contextJSON'; continue; }
      const items = itemsFrom(node);
      if (!items.length) { last = 'sin medios'; continue; }
      items.meta = metaOf(node);
      return items;
    } catch (e) { last = String(e.message).slice(0, 60); }
  }
  throw new Error(`ig-embed ${last}`);
}

/** Devuelve items (con .meta) o lanza. `cookies` = ruta del cookies.txt o null. */
async function extract(url, cookies) {
  const code = shortcodeOf(url);
  if (!code) throw new Error('No es un enlace de publicación de Instagram');
  const errs = [];
  const px = (items) => Math.max(0, ...items.filter(i => i.kind === 'video').map(i => (i.dash?.width || i.width || 0) * (i.dash?.height || i.height || 0)));
  if (cookies) {
    try {
      const app = await viaApp(code, cookieHeader(cookies));
      // La API de la app a veces limita a 720p: si la consulta web pública trae más resolución, se usa esa.
      if (app.some(i => i.kind === 'video') && px(app) < 1080 * 1080 * 0.9) {
        try {
          const web = await viaWeb(code, cookieHeader(cookies)).catch(() => viaGraphql(code));
          console.log(`[igFast] app=${px(app)}px web=${px(web)}px`);
          if (px(web) > px(app)) { web.meta = app.meta || web.meta; return web; }
        } catch (e) { console.log('[igFast] web sin mejora: ' + e.message.slice(0, 80)); }
      }
      return app;
    } catch (e) {
      errs.push(e.message);
      // La API de la app falló (p. ej. "sin items"): probar el endpoint web con la misma sesión antes de rendirse.
      try { return await viaWeb(code, cookieHeader(cookies)); } catch (e2) { errs.push(e2.message); }
    }
  }
  try { return await viaGraphql(code); } catch (e) { errs.push(e.message); }
  try { return await viaEmbed(code); } catch (e) { errs.push(e.message); }
  throw new Error(errs.join(' | '));
}

module.exports = { nodeFromEmbed, extract, shortcodeOf, mediaId, itemsFrom, parseDash };
