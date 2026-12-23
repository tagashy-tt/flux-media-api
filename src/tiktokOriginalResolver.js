'use strict';

// Parses a direct original MP4 URL only when it is already exposed in a response.
// It does not guess CDN path tokens or attempt to bypass Cloudflare protections.
function extractOriginalUrl(payload, videoId) {
  const id = String(videoId || '').trim();
  if (!/^\d{8,}$/.test(id)) return null;
  let text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  text = text.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/\\u003[aA]/g, ':');
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>\\]+/gi)) {
    const candidate = match[0].replace(/[),.;]+$/, '');
    try {
      const u = new URL(candidate);
      const host = u.hostname.toLowerCase();
      if ((host === 'tokcdn.com' || host.endsWith('.tokcdn.com')) && u.pathname.includes(`${id}_original.mp4`)) return u.href;
    } catch { /* ignore malformed URL */ }
  }
  return null;
}

function toVariant(url) {
  return url ? { width: null, height: null, fps: null, bitrate: null, codec: null, source: 'tiktok-original-cdn', urls: [url] } : null;
}

module.exports = { extractOriginalUrl, toVariant };
