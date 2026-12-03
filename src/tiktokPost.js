'use strict';
/**
 * tiktokPost.js — posts de FOTOS de TikTok (slideshows y live photos).
 * Lee la página del post (imagePost.images[]): cada foto trae su imagen y, en las live photos, un clip de video.
 * Si la página no se deja leer desde el servidor, prueba gallery-dl. Devuelve null si el post no es de fotos
 * (así el flujo normal de video no cambia).
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const VIDEO_URL = /(mime_type=video|\.mp4(\?|$)|\/video\/tos|video_mp4)/i;
const IMAGE_URL = /\.(jpe?g|png|webp|heic|avif)(\?|~|$)/i;

const isHttp = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
const isClip = (u) => isHttp(u) && VIDEO_URL.test(u) && !IMAGE_URL.test(u.split('?')[0]);

/** Primer enlace de video dentro de un objeto (prioriza campos llamados live/video/motion/clip). */
function clipIn(node, depth = 0) {
  if (!node || depth > 5) return null;
  if (typeof node === 'string') return isClip(node) ? node : null;
  if (Array.isArray(node)) { for (const x of node) { const u = clipIn(x, depth + 1); if (u) return u; } return null; }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) if (/live|video|motion|clip/i.test(k)) { const u = clipIn(v, depth + 1); if (u) return u; }
    for (const v of Object.values(node)) { const u = clipIn(v, depth + 1); if (u) return u; }
  }
  return null;
}
const stillOf = (img) => {
  const list = img?.imageURL?.urlList || img?.displayImage?.urlList || img?.image?.urlList || [];
  return list.find((u) => isHttp(u) && !isClip(u)) || null;
};

/** itemStruct de la página (SIGI_STATE o __UNIVERSAL_DATA_FOR_REHYDRATION__). */
function itemFromHtml(html) {
  const grab = (id) => { const m = html.match(new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`)); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } };
  const u = grab('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  const scope = u?.__DEFAULT_SCOPE__ || {};
  const fromU = scope['webapp.video-detail']?.itemInfo?.itemStruct || Object.values(scope).map((v) => v?.itemInfo?.itemStruct).find(Boolean);
  if (fromU) return fromU;
  const s = grab('SIGI_STATE');
  const id = s?.ItemModule && Object.keys(s.ItemModule)[0];
  return id ? s.ItemModule[id] : null;
}

function build(url, item, extractor) {
  const imgs = item?.imagePost?.images;
  if (!Array.isArray(imgs) || !imgs.length) return null;
  const slides = imgs.map((img, i) => ({ index: i + 1, photo: stillOf(img), video: clipIn(img) })).filter((s) => s.photo || s.video);
  if (!slides.length) return null;
  return result(url, slides, extractor, item);
}

function result(url, slides, extractor, item = {}) {
  const photos = slides.filter((s) => s.photo).map((s, i) => ({ index: i + 1, url: s.photo }));
  const videos = slides.filter((s) => s.video).map((s, i) => ({ index: i + 1, url: s.video }));
  return {
    id: item.id || (String(url).match(/\/(?:photo|video)\/(\d{8,})/) || [])[1] || null,
    title: item.desc || null,
    uploader: item.author?.uniqueId || null,
    uploader_full_name: item.author?.nickname || null,
    description: item.desc || null,
    duration: null,
    webpage_url: url,
    thumbnail: photos[0]?.url || null,
    ext: null,
    platform: 'tiktok',
    extractor,
    like_count: item.stats?.diggCount ?? null,
    comment_count: item.stats?.commentCount ?? null,
    view_count: item.stats?.playCount ?? null,
    timestamp: Number(item.createTime) || null,
    media_type: videos.length ? 'live_photos' : 'photo',
    photo_count: photos.length,
    video_count: videos.length,
    photos,
    videos,
    slides, // una entrada por foto: { index, photo, video|null } (video = clip de la live photo)
  };
}

async function fromPage(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  const html = await res.text();
  const item = itemFromHtml(html);
  if (!item) throw new Error(`la página no trae datos del post (HTTP ${res.status})`);
  const imgs = item.imagePost?.images;
  if (!Array.isArray(imgs) || !imgs.length) return null; // es un video normal
  const first = imgs[0] || {};
  console.log(`[tiktok-post] ${imgs.length} fotos · claves de la foto 1: ${Object.keys(first).join(',')} · clips: ${imgs.filter((i) => clipIn(i)).length}`);
  return build(res.url || url, item, 'tiktok-page');
}

/** gallery-dl: [[3, url, meta]…] → foto/video por extensión; si hay tantos clips como fotos se emparejan por orden. */
async function fromGalleryDl(url, runGalleryDl) {
  const { stdout } = await runGalleryDl(['--no-input', '-j', url], 30_000);
  const msgs = JSON.parse(stdout);
  const photos = []; const videos = []; let meta = {};
  for (const m of Array.isArray(msgs) ? msgs : []) {
    if (m[0] === 2) meta = { ...meta, ...(m[1] || {}) };
    if (m[0] !== 3) continue;
    const u = String(m[1] || '').replace(/^ytdl:/, '');
    if (!isHttp(u)) continue;
    const ext = String(m[2]?.extension || '').toLowerCase();
    if (/^(mp4|m4v|mov|webm)$/.test(ext) || isClip(u)) videos.push(u); else photos.push(u);
  }
  if (!photos.length && !videos.length) return null;
  if (!photos.length) return null; // solo video: flujo normal
  const slides = photos.map((p, i) => ({ index: i + 1, photo: p, video: videos.length === photos.length ? videos[i] : null }));
  return result(url, slides, 'gallery-dl', { desc: meta.desc, author: { uniqueId: meta.uploader || meta.author?.uniqueId }, id: meta.id });
}

/** → resultado de /extract o null si no es un post de fotos. Lanza solo si ningún método pudo leer el post. */
async function fromApis(url) {
  const r = await require('./tiktokApis').resolve(url);
  if (!r.images.length) return null;
  const live = Array.isArray(r.live) ? r.live : [];
  return result(url, r.images.map((u, i) => ({ index: i + 1, photo: u, video: live[i] || null })), `api:${r.via}`, { desc: r.meta.title, author: { uniqueId: r.meta.author }, id: r.meta.id });
}

async function extract(url, { runGalleryDl } = {}) {
  const errors = [];
  let page = null;
  try { page = await fromPage(url); } catch (e) { errors.push(`página: ${e.message}`); }
  if (page?.video_count) return page;
  // tikwm entrega los clips de las live photos en `live_images`: se pide aunque la página haya dado las fotos
  try { const api = await fromApis(url); if (api?.video_count) return api; if (!page && api) { page = api; } } catch (e) { errors.push(`apis: ${String(e.message).slice(0, 120)}`); }
  if (page) return page;
  if (runGalleryDl) { try { return await fromGalleryDl(url, runGalleryDl); } catch (e) { errors.push(`gallery-dl: ${String(e.message).slice(0, 160)}`); } }
  console.log(`[tiktok-post] sin datos de fotos (${errors.join(' | ')})`);
  return null; // que siga el flujo normal (yt-dlp)
}

module.exports = { extract, clipIn, stillOf, itemFromHtml, build, isClip };
