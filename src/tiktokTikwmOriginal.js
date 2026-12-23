'use strict';

// Permanent TikWM adapter. Uses the documented/public JSON response shape already
// used by TikWM's web API; it does not synthesize CDN paths or bypass challenges.
// An "_original.mp4" URL is treated as original only when TikWM actually returns it.
const UA = process.env.TIKTOK_TIKWM_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const DEV_URL = 'https://api.tikwmapi.com/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  id = id || (d.id ? String(d.id) : null);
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
      width: null, height: null, fps: null, codec: null,
      // Estimación; el valor real se mide luego con ffprobe.
      bitrate: x.source === 'tikwm-hd' && d.hd_size > 0 && d.duration > 0 ? Math.round(d.hd_size * 8 / d.duration) : null,
      source: x.source, original: x.original, urls: [x.url]
    }))
  };
}

/** Con TIKTOK_TIKWM_API_KEY: API de desarrollador; siempre queda la pública como respaldo. */
function endpoints() {
  const list = [];
  const key = process.env.TIKTOK_TIKWM_API_KEY;
  if (key) list.push({ name: 'developer', url: process.env.TIKTOK_TIKWM_API_URL || DEV_URL, key });
  list.push({ name: 'public', url: process.env.TIKTOK_TIKWM_API || 'https://www.tikwm.com/api/' });
  return list;
}

async function callApi(endpoint, url, id, ms) {
  const target = new URL(endpoint.url);
  if (target.protocol !== 'https:') throw new Error('la URL de TikWM debe usar HTTPS');
  target.searchParams.set('url', url);
  target.searchParams.set('hd', '1');
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  if (endpoint.key) {
    const rapid = target.hostname.endsWith('.rapidapi.com');
    headers[process.env.TIKTOK_TIKWM_KEY_HEADER || (rapid ? 'x-rapidapi-key' : 'x-tikwmapi-key')] = endpoint.key;
    if (rapid) headers['x-rapidapi-host'] = target.hostname;
  } else {
    headers.Referer = 'https://www.tikwm.com/';
    const cookie = configuredCookieHeader(target.hostname);
    if (cookie) headers.Cookie = cookie;
  }
  for (let attempt = 0; ; attempt++) {
    // redirect 'error': la clave nunca debe reenviarse a otro host.
    const res = await fetch(target, { headers, redirect: endpoint.key ? 'error' : 'follow', signal: AbortSignal.timeout(ms) });
    const data = res.ok ? await res.json() : null;
    const limited = res.status === 429 || /limit/i.test(data?.code !== 0 ? String(data?.msg) : '');
    if (limited && attempt === 0) { await sleep(1200); continue; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Los enlaces relativos de la API de desarrollador apuntan a tikwm.com.
    const host = endpoint.key ? 'www.tikwm.com' : target.hostname;
    return normalize(data, id, host);
  }
}

async function request(url, id, ms = Number(process.env.TIKTOK_TIKWM_MS || 7000)) {
  id = id || videoId(url);
  const errors = [];
  for (const endpoint of endpoints()) {
    try {
      const result = await callApi(endpoint, url, id, ms);
      const original = result.variants.some(v => v.original);
      console.log(`[tiktok-tikwm-original] ${endpoint.name} OK original=${original ? 'sí' : 'no'} variants=${result.variants.length}`);
      if (!original && /^(on|true|1)$/i.test(process.env.TIKTOK_TIKWM_BROWSER || '')) {
        try {
          const extra = await require('./tiktokTikorgzo').request(url, id || result.id);
          result.variants.unshift(...extra.variants);
        } catch (e) { console.warn(`[tiktok-tikorgzo] ${String(e.message).slice(0, 120)}`); }
      }
      return result;
    } catch (e) { errors.push(`${endpoint.name}: ${String(e.message).slice(0, 100)}`); }
  }
  try {
    const fallback = await require('./tiktokTikorgzo').request(url, id);
    console.log(`[tiktok-tikorgzo] OK variants=${fallback.variants.length}`);
    return fallback;
  } catch (e) {
    throw new Error(`TikWM ${errors.join(' | ')}; Tikorgzo: ${String(e.message).slice(0, 180)}`);
  }
}

module.exports = { request, normalize, safeOriginalFrom, videoId, parseNetscapeCookies, configuredCookieHeader, endpoints };
