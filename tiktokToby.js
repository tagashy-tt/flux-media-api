'use strict';
/**
 * TobyG74 TikTok adapter. Tries the v3 HD backend first, then v1. URLs are
 * returned as candidates only; server.js downloads and verifies each file
 * with ffprobe before selecting it. No transcoding is performed here.
 */
const isHttp = value => typeof value === 'string' && /^https?:\/\//i.test(value);
const looksLikeVideo = (url, key = '') => /\.(mp4|m4v|mov)(\?|$)/i.test(url) || /video|play|download|hd|origin|bitrate/i.test(key);

function collect(node, key, out, seen, depth = 0) {
  if (depth > 9 || node == null) return;
  if (typeof node === 'string') {
    if (!isHttp(node) || !looksLikeVideo(node, key) || seen.has(node)) return;
    // Keep known TikTok media/CDN hosts only; avoid returning profile/avatar/cover links.
    let host = '';
    try { host = new URL(node).hostname.toLowerCase(); } catch { return; }
    if (!/(tiktok|tiktokcdn|tiktokv|byteoversea|ibytedtos|muscdn|bytecdn)/i.test(host)) return;
    seen.add(node);
    const k = String(key || '').toLowerCase();
    const priority = /video.?hd|hd.?video|download.?addr|origin|play.?addr/i.test(k) ? 100 :
      /hd|high|no.?watermark/i.test(k) ? 80 : /video|play|download/i.test(k) ? 50 : 10;
    out.push({ url: node, source: `toby:${key || 'url'}`, priority });
    return;
  }
  if (Array.isArray(node)) {
    for (const value of node) collect(value, key, out, seen, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, value] of Object.entries(node)) collect(value, key ? `${key}.${k}` : k, out, seen, depth + 1);
  }
}

async function resolve(url) {
  // Lazy import prevents a package startup issue from breaking unrelated platforms.
  const Tiktok = require('@tobyg74/tiktok-api-dl');
  const errors = [];
  const candidates = [];
  const seen = new Set();
  for (const version of ['v3', 'v1']) {
    try {
      const response = await Tiktok.Downloader(url, { version });
      if (response?.status && response.status !== 'success') {
        throw new Error(response.message || `status=${response.status}`);
      }
      collect(response?.result ?? response, `result-${version}`, candidates, seen);
      // The v3 response may expose its preferred URL directly as videoHD.
      collect(response?.result?.videoHD, 'videoHD', candidates, seen);
      if (candidates.length) {
        console.log(`[tiktok-toby] ${version} OK: ${candidates.length} candidate(s)`);
        // Try v1 too: it can expose a different original/playAddr than v3.
      } else errors.push(`${version}: no video URL`);
    } catch (error) {
      errors.push(`${version}: ${String(error.message || error).slice(0, 120)}`);
    }
  }
  candidates.sort((a, b) => b.priority - a.priority);
  if (!candidates.length) throw new Error(errors.join(' | ') || 'Toby returned no video URL');
  console.log(`[tiktok-toby] candidates=${candidates.length}; ${errors.join(' | ')}`);
  return candidates;
}

module.exports = { resolve, collect };
