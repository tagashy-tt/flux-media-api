'use strict';

// Permanent TikWM adapter. Uses the documented/public JSON response shape already
// used by TikWM's web API; it does not synthesize CDN paths or bypass challenges.
// An "_original.mp4" URL is treated as original only when TikWM actually returns it.
const UA = process.env.TIKTOK_TIKWM_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const isHttp = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);

function parseNetscapeCookies(text, domain = 'www.tikwm.com') {
  const wanted = String(domain || '').toLowerCase();
  const pairs = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line || line.startsWith('#') || !line.includes('\t')) continue;
    const fields = line.split('\t');
    if (fields.length < 7) continue;
    const [cookieDomain, , cookiePath, secure, expires, name, value] = fields;
    const host = String(cookieDomain).replace(/^#HttpOnly_/i, '').replace(/^\./, '').toLowerCase();
    if (!(wanted === host || wanted.endsWith(`.${host}`))) continue;
    if (cookiePath && !'/'.startsWith(cookiePath) && cookiePath !== '/') continue;
    if (secure === 'TRUE' && !/^https:/i.test(`https://${wanted}`)) continue;
    if (Number(expires) > 0 && Number(expires) < Math.floor(Date.now() / 1000)) continue;
    if (name && !/[;\s=]/.test(name) && !/[;\r\n]/.test(value)) pairs.set(name, value);
  }
  return [...pairs].map(([k, v]) => `${k}=${v}`).join('; ');
}

function configuredCookieHeader(host) {
  let raw = '';
  if (process.env.TIKTOK_TIKWM_COOKIES_B64) {
    try { raw = Buffer.from(process.env.TIKTOK_TIKWM_COOKIES_B64, 'base64').toString('utf8'); }
    catch { throw new Error('TIKTOK_TIKWM_COOKIES_B64 inválido'); }
  } else if (process.env.TIKTOK_TIKWM_COOKIES) {
    raw = process.env.TIKTOK_TIKWM_COOKIES;
  }
  if (!raw) return '';
  // Accept a Netscape cookie jar or a plain Cookie header. Never log cookie values.
  return raw.includes('\t') ? parseNetscapeCookies(raw, host) : raw.trim();
}

function videoId(url) {
  const s = String(url || '');
  return (s.match(/(?:\/video\/|\/photo\/|item_id=)(\d{8,})/i) || [])[1] ||
    (s.match(/\b(\d{18,})\b/) || [])[1] || null;
}

function safeOriginalFrom(value, id) {
  if (!id) return null;
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value ?? ''); }
  catch { return null; }
  text = text.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\]+/gi)) {
    const raw = m[0].replace(/[),.;]+$/, '');
    try {
      const u = new URL(raw);
      const h = u.hostname.toLowerCase();
      if ((h === 'tokcdn.com' || h.endsWith('.tokcdn.com')) &&
          u.pathname.includes(`${id}_original.mp4`)) return u.href;
    } catch {}
  }
  return null;
}

function normalize(j, id, host = 'www.tikwm.com') {
  if (!j || j.code !== 0 || !j.data) throw new Error(String(j?.msg || `TikWM code ${j?.code}`).slice(0, 100));
  const d = j.data;
  const abs = (v) => {
    if (typeof v !== 'string') return null;
    const value = v.startsWith('/') ? `https://${host}${v}` : v;
    try {
      const u = new URL(value);
      return u.protocol === 'https:' ? u.href : null;
    } catch { return null; }
  };
  const original = safeOriginalFrom(j, id);
  const links = [];
  if (original) links.push({ url: original, source: 'tikwm-original-cdn', original: true });
  for (const [key, source] of [['hdplay', 'tikwm-hd'], ['play', 'tikwm-play']]) {
    const url = abs(d[key]);
    if (url && !links.some(x => x.url === url)) links.push({ url, source, original: false });
  }
  if (!links.length) throw new Error('TikWM no devolvió enlaces de vídeo');
  return {
    id: String(d.id || id || ''),
    title: d.title || '',
    author: d.author?.unique_id || '',
    duration: Number(d.duration) || null,
    variants: links.map(x => ({
      width: null, height: null, fps: null, bitrate: null, codec: null,
      source: x.source, original: x.original, urls: [x.url]
    }))
  };
}

async function request(url, id, ms = Number(process.env.TIKTOK_TIKWM_MS || 7000)) {
  const endpoint = process.env.TIKTOK_TIKWM_API || 'https://www.tikwm.com/api/';
  const target = new URL(endpoint);
  if (target.protocol !== 'https:') throw new Error('TIKTOK_TIKWM_API debe usar HTTPS');
  target.searchParams.set('url', url);
  target.searchParams.set('hd', '1');
  const cookie = configuredCookieHeader(target.hostname);
  const headers = { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://www.tikwm.com/' };
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(target, { headers, signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const result = normalize(data, id || videoId(url), target.hostname);
    const original = result.variants.some(v => v.original);
    console.log(`[tiktok-tikwm-original] API OK original=${original ? 'sí' : 'no'} variants=${result.variants.length}`);
    return result;
  } catch (apiError) {
    console.warn(`[tiktok-tikwm-original] API unavailable: ${String(apiError.message).slice(0, 100)}; trying Tikorgzo browser`);
    try {
      const result = await require('./tiktokTikorgzo').request(url, id || videoId(url));
      console.log(`[tiktok-tikorgzo] OK variants=${result.variants.length}`);
      return result;
    } catch (browserError) {
      throw new Error(`TikWM API: ${String(apiError.message).slice(0, 100)}; Tikorgzo: ${String(browserError.message).slice(0, 180)}`);
    }
  }
}

module.exports = { request, normalize, safeOriginalFrom, videoId, parseNetscapeCookies, configuredCookieHeader };
