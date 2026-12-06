'use strict';
/**
 * ytPost.js — publicaciones de la pestaña Comunidad de YouTube (youtube.com/post/…): imágenes, texto y autor.
 * Cobalt y yt-dlp no las soportan; aquí se lee la página pública y se saca la imagen en su tamaño original.
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const isPost = (url) => { try { const u = new URL(url); return /(^|\.)youtube\.com$/i.test(u.hostname) && /^\/post\/[\w-]+/i.test(u.pathname); } catch { return false; } };

/** Busca en todo el JSON los nodos con esa clave. */
function findAll(node, key, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) findAll(x, key, out); return out; }
  for (const [k, v] of Object.entries(node)) { if (k === key) out.push(v); findAll(v, key, out); }
  return out;
}
const runs = (t) => (t?.runs || []).map(r => r.text).join('') || t?.simpleText || '';
const full = (u) => String(u).replace(/^\/\//, 'https://').replace(/=s\d+[^/?#]*$/, '=s0'); // =s0 = tamaño original

function parse(html) {
  const m = html.match(/ytInitialData\s*=\s*(\{.+?\});\s*<\/script>/s);
  if (!m) throw new Error('YouTube no devolvió los datos de la publicación');
  const data = JSON.parse(m[1]);
  const photos = []; const seen = new Set();
  for (const r of findAll(data, 'backstageImageRenderer')) {
    const th = (r?.image?.thumbnails || []).filter(t => t?.url).sort((a, b) => (b.width * b.height || 0) - (a.width * a.height || 0))[0];
    if (!th) continue;
    const url = full(th.url); if (seen.has(url)) continue; seen.add(url);
    photos.push({ index: photos.length + 1, url, ext: 'jpg', width: th.width || undefined, height: th.height || undefined });
  }
  const post = findAll(data, 'backstagePostRenderer')[0] || findAll(data, 'sharedPostRenderer')[0] || {};
  const text = runs(post.contentText) || '';
  const videoId = findAll(data, 'videoRenderer')[0]?.videoId || null;
  return { photos, text, author: runs(post.authorText), videoId };
}

async function extract(url) {
  const u = new URL(url);
  const r = await fetch(`https://www.youtube.com${u.pathname}?hl=en`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'CONSENT=YES+1; SOCS=CAI' },
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error(`YouTube HTTP ${r.status}`);
  const p = parse(await r.text());
  if (!p.photos.length) throw new Error(p.videoId ? 'La publicación trae un video, no imágenes' : 'La publicación no tiene imágenes');
  return {
    id: u.pathname.split('/')[2] || null, title: p.text ? p.text.slice(0, 200) : null, uploader: p.author || null, description: p.text || null,
    webpage_url: `https://www.youtube.com${u.pathname}`, thumbnail: p.photos[0].url, platform: 'youtube', extractor: 'yt-post',
    media_type: 'photo', photo_count: p.photos.length, video_count: 0, photos: p.photos, videos: [], video_id: p.videoId
  };
}

module.exports = { isPost, extract, parse };
