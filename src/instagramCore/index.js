'use strict';

/**
 * FLUX Instagram Core — pure parsing/normalization layer.
 * It only processes media metadata explicitly returned by Instagram's public
 * embed/web responses or an authorized session response. It does not perform
 * requests, impersonate clients, or bypass access controls.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const isHttp = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

function shortcodeOf(value) {
  try {
    const url = new URL(value);
    if (!/(^|\.)instagram\.com$/i.test(url.hostname) && !/(^|\.)instagr\.am$/i.test(url.hostname)) return null;
    return (url.pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i) || [])[1] || null;
  } catch { return null; }
}

function mediaId(code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(code)) throw new Error('shortcode inválido');
  let id = 0n;
  for (const ch of code.slice(0, 11)) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new Error('shortcode inválido');
    id = id * 64n + BigInt(index);
  }
  return id.toString();
}

function bestImage(list) {
  return (Array.isArray(list) ? list : []).filter(x => x && isHttp(x.url))
    .sort((a, b) => ((Number(b.width) || 0) * (Number(b.height) || 0)) - ((Number(a.width) || 0) * (Number(a.height) || 0)))[0];
}
function extensionOf(value) {
  try { return (new URL(value).pathname.match(/\.([a-z0-9]{2,4})$/i) || [])[1]?.toLowerCase() || null; }
  catch { return null; }
}
function parseDash(xml) {
  if (typeof xml !== 'string' || !xml.trim()) return null;
  const decode = value => value.replace(/&amp;/g, '&').replace(/&#38;/g, '&').trim();
  const representations = [];
  for (const set of xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi)) {
    const audio = /contentType="audio"|mimeType="audio/i.test(set[1]);
    for (const rep of set[2].matchAll(/<Representation\b([^>]*)>[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/gi)) {
      const attr = key => (rep[1].match(new RegExp(`\\b${key}="([^"]*)"`, 'i')) || [])[1];
      const url = decode(rep[2]);
      if (!isHttp(url)) continue;
      representations.push({ audio, url, width: Number(attr('width')) || 0, height: Number(attr('height')) || 0,
        bw: Number(attr('bandwidth')) || 0, codecs: attr('codecs') || '' });
    }
  }
  const videos = representations.filter(x => !x.audio);
  const video = videos.sort((a, b) => (b.width * b.height - a.width * a.height) ||
    ((/avc1|h264/i.test(b.codecs) ? 1 : 0) - (/avc1|h264/i.test(a.codecs) ? 1 : 0)) || b.bw - a.bw)[0];
  const audio = representations.filter(x => x.audio).sort((a, b) => b.bw - a.bw)[0];
  return video ? { video: video.url, audio: audio?.url || null, width: video.width, height: video.height } : null;
}

function itemsFrom(node) {
  if (!node || typeof node !== 'object') return [];
  const output = [];
  const addOne = media => {
    if (!media || typeof media !== 'object') return;
    const versions = Array.isArray(media.video_versions) ? media.video_versions.filter(v => isHttp(v?.url)) : [];
    const selected = bestImage(versions);
    const videoUrl = selected?.url || (media.is_video && isHttp(media.video_url) ? media.video_url : null);
    if (videoUrl) {
      const dash = parseDash(media.video_dash_manifest);
      const dashIsBetter = dash && dash.audio && (dash.width * dash.height) >=
        ((Number(selected?.width) || Number(media.original_width) || 0) * (Number(selected?.height) || Number(media.original_height) || 0));
      const cover = bestImage(media.image_versions2?.candidates) || (isHttp(media.display_url) ? { url: media.display_url } : null);
      output.push({ kind: 'video', url: videoUrl, ext: extensionOf(videoUrl) || 'mp4',
        width: Number(selected?.width) || Number(media.original_width) || Number(media.dimensions?.width) || undefined,
        height: Number(selected?.height) || Number(media.original_height) || Number(media.dimensions?.height) || undefined,
        duration: Number(media.video_duration) || undefined, thumbnail: cover?.url || null,
        dash: dashIsBetter ? dash : undefined });
      return;
    }
    const photo = bestImage(media.image_versions2?.candidates) || (isHttp(media.display_url) ? { url: media.display_url } : null);
    if (photo) output.push({ kind: 'photo', url: photo.url, ext: extensionOf(photo.url) || 'jpg',
      width: Number(media.original_width) || Number(media.dimensions?.width) || Number(photo.width) || undefined,
      height: Number(media.original_height) || Number(media.dimensions?.height) || Number(photo.height) || undefined });
  };
  const children = Array.isArray(node.carousel_media) ? node.carousel_media :
    node.edge_sidecar_to_children?.edges?.map(edge => edge?.node).filter(Boolean);
  if (children?.length) children.forEach(addOne); else addOne(node);
  return output;
}
function metaOf(node) {
  const caption = node?.caption?.text || node?.edge_media_to_caption?.edges?.[0]?.node?.text || null;
  return { title: caption ? caption.slice(0, 200) : null, uploader: node?.user?.username || node?.owner?.username || null, description: caption };
}

module.exports = { isHttp, shortcodeOf, mediaId, bestImage, extensionOf, parseDash, itemsFrom, metaOf };
