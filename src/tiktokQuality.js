'use strict';
// Reglas de calidad de TikTok (mismas que python/tiktok_api.py).
// Orden: dentro de los límites > sin marca de agua > nivel de resolución > fps>=15 > bitrate*sqrt(fps) > original.

function tier(width, height) {
  const s = Math.min(Number(width) || 0, Number(height) || 0);
  if (s >= 2100) return 2160; // tolera recortes del encoder (2156p, 1076p…)
  if (s >= 1400) return 1440;
  if (s >= 1060) return 1080;
  if (s >= 700) return 720;
  if (s >= 520) return 540;
  return s;
}

function eligible(c) {
  const s = Math.min(Number(c.width) || 0, Number(c.height) || 0);
  const fps = Number(c.fps) || 0;
  if (s > 2200) return false;
  // 1080p y 2K hasta 120 fps; 4K hasta 60 (FPS_4K=120 lo sube: H.264 4K120 exige nivel 6.0 y casi ningún celular lo decodifica).
  const max4k = Math.min(120, Math.max(30, Number(process.env.FPS_4K) || 60));
  return fps <= (tier(c.width, c.height) >= 2160 ? max4k + 0.5 : 120.5);
}

const isWatermarked = (c) => /download_?addr|wmplay/i.test(c.source || '');
const isOriginal = (c) => Boolean(c.original) || /original/i.test(c.source || '') ||
  /_original\.mp4/i.test(c.url || c.urls?.[0] || '');

function rankKey(c) {
  const fps = Number(c.fps) || 30;
  return [eligible(c) ? 1 : 0, isWatermarked(c) ? 0 : 1, tier(c.width, c.height),
    fps >= 14.5 ? 1 : 0, (Number(c.bitrate) || 0) * Math.sqrt(fps), isOriginal(c) ? 1 : 0, fps];
}

/** Negativo si `a` es mejor que `b` (para Array.sort). */
function compare(a, b) {
  const x = rankKey(a); const y = rankKey(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
}

/** Orden de descarga antes de verificar: original y TikWM van primero para que ningún recorte los descarte. */
function downloadOrder(list) {
  const priority = (c) => isOriginal(c) ? 0 : /^(tikwm|tikorgzo)/.test(c.source || '') ? 1 : 2;
  const seen = new Set();
  return [...list].sort((a, b) => priority(a) - priority(b) || compare(a, b))
    .filter((c) => c.url && !seen.has(c.url) && seen.add(c.url));
}

/** Salida JSON de ffprobe → medidas reales del archivo. */
function fromProbe(data, fileSize, fallback = {}) {
  const s = data?.streams?.[0] || {};
  const rate = (v) => { const [n, d] = String(v || '').split('/').map(Number); return n > 0 && d > 0 ? n / d : 0; };
  const r = rate(s.r_frame_rate);
  const duration = Number(data?.format?.duration) || 0;
  return {
    width: Number(s.width) || Number(fallback.width) || 0,
    height: Number(s.height) || Number(fallback.height) || 0,
    // r_frame_rate puede ser la base de tiempo (90000/1); manda el promedio.
    fps: rate(s.avg_frame_rate) || (r <= 240 ? r : 0) || Number(fallback.fps) || 0,
    bitrate: Number(s.bit_rate) || (duration && fileSize ? Math.round(fileSize * 8 / duration) : 0) ||
      Number(data?.format?.bit_rate) || Number(fallback.bitrate) || 0,
    codec: s.codec_name || null,
    source: fallback.source, original: fallback.original, url: fallback.url,
  };
}

/** Las cookies de TikTok solo viajan a dominios de TikTok (nunca a tikwm/tokcdn). */
function headersFor(mediaUrl, headers = {}) {
  const { Cookie, ...rest } = headers;
  let host = '';
  try { host = new URL(mediaUrl).hostname.toLowerCase(); } catch { return rest; }
  const own = /(^|\.)(tiktok\.com|tiktokv\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|byteoversea\.com|ibytedtos\.com|muscdn\.com)$/.test(host);
  return Cookie && own ? { ...rest, Cookie } : rest;
}

module.exports = { tier, eligible, compare, downloadOrder, fromProbe, headersFor, isOriginal };
