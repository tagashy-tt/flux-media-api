'use strict';

// Tikorgzo-inspired TikWM Original Downloader browser flow.
// Uses the public page as documented by Scoofszlo/Tikorgzo; it does not
// defeat CAPTCHA/Cloudflare checks. Interactive challenges require a human.
const { configuredCookieHeader, videoId } = require('./tiktokTikwmOriginal');

const PAGE_URL = 'https://www.tikwm.com/originalDownloader.html';
const UA = process.env.TIKTOK_TIKWM_UA || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const PROFILE = process.env.TIKTOK_TIKWM_PROFILE_DIR || '/tmp/flux-tikwm-profile';
let contextPromise = null;
let browserQueue = Promise.resolve();

async function getPersistentContext() {
  if (!contextPromise) {
    const { chromium } = require('playwright-core');
    contextPromise = chromium.launchPersistentContext(PROFILE, { headless: true, executablePath: CHROME, userAgent: UA, viewport: { width: 1280, height: 800 }, locale: 'en-US', acceptDownloads: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] })
      .catch(error => { contextPromise = null; throw error; });
  }
  return contextPromise;
}

function cookiePairs(header) {
  return String(header || '').split(';').map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.indexOf('=');
    return i > 0 ? { name: x.slice(0, i), value: x.slice(i + 1), domain: '.tikwm.com', path: '/', secure: true, httpOnly: false, sameSite: 'Lax' } : null;
  }).filter(Boolean);
}

async function geminiDiagnose(title, body) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { configured: false, diagnosis: 'Gemini no está configurado; revisión manual necesaria.' };
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const prompt = `Diagnostica esta página de TikWM. No intentes resolver CAPTCHA, evadir Cloudflare, automatizar verificaciones ni recomendar bypass. Clasifica únicamente: normal, rate_limit, cloudflare_managed_check, interactive_captcha, page_error. Devuelve una recomendación segura y breve para intervención humana si es necesaria.\nTITLE: ${String(title).slice(0, 300)}\nPAGE TEXT: ${String(body).slice(0, 2500)}`;
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.1, maxOutputTokens: 180 } }),
      signal: AbortSignal.timeout(9000)
    });
    if (!response.ok) return { configured: true, diagnosis: `Gemini HTTP ${response.status}` };
    const data = await response.json();
    const diagnosis = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join(' ').slice(0, 700) || 'Gemini no devolvió diagnóstico.';
    return { configured: true, diagnosis };
  } catch (error) {
    return { configured: true, diagnosis: `Gemini no disponible: ${String(error.message).slice(0, 120)}` };
  }
}

function isAllowedDownload(raw, id) {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || !(host === 'tokcdn.com' || host.endsWith('.tokcdn.com'))) return false;
    return !id || u.href.includes(id);
  } catch { return false; }
}

/** Entre los enlaces permitidos: primero _original.mp4; nunca el que dice "con marca de agua". */
function pickLink(links, id) {
  const ok = links.filter((l) => isAllowedDownload(l.href, id) && !/with\s+watermark/i.test(l.text));
  return (ok.find((l) => /_original\.mp4(?:[?#]|$)/i.test(l.href)) || ok[0])?.href || null;
}

async function request(url, expectedId = videoId(url)) {
  const run = async () => {
    if (!process.env.TIKTOK_TIKWM_BROWSER || /^(off|false|0)$/i.test(process.env.TIKTOK_TIKWM_BROWSER)) {
      throw new Error('Tikorgzo browser desactivado (TIKTOK_TIKWM_BROWSER=on para habilitarlo)');
    }
    let context;
    let page;
    try {
      context = await getPersistentContext();
      const cookieHeader = configuredCookieHeader('www.tikwm.com');
      const cookies = cookiePairs(cookieHeader);
      if (cookies.length) await context.addCookies(cookies);
      page = await context.newPage();
      await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(1800);

      let title = await page.title().catch(() => '');
      let body = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
      const challenge = /just a moment|attention required|verify you are human|checking your browser|cloudflare/i.test(`${title}\n${body.slice(0, 1000)}`);
      if (challenge) {
        const gemini = await geminiDiagnose(title, body);
        throw new Error(`TIKWM_CLOUDFLARE_CHALLENGE: verificación interactiva pendiente. ${gemini.diagnosis}`);
      }

      await page.locator('input#params').fill(url, { timeout: 12000 });
      await page.locator("button:has-text('Submit')").click({ timeout: 12000 });
      const limit = /Free Api Limit: 1 request\/second/i;
      let href = null;
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(1000);
        title = await page.title().catch(() => '');
        body = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '');
        if (limit.test(body)) { await page.waitForTimeout(1500); continue; }
        if (/just a moment|attention required|verify you are human|cloudflare/i.test(`${title}\n${body.slice(0, 1000)}`)) {
          const gemini = await geminiDiagnose(title, body);
          throw new Error(`TIKWM_CLOUDFLARE_CHALLENGE: verificación interactiva pendiente. ${gemini.diagnosis}`);
        }
        const links = await page.$$eval('a[href]', (as) => as.map((a) => ({ href: a.href, text: a.textContent || '' }))).catch(() => []);
        href = pickLink(links, expectedId);
        if (href) break;
        if (/Url parsing is failed|Url parse fail/i.test(body)) throw new Error('TikWM no pudo procesar el enlace.');
      }
      if (!href) throw new Error('Tikorgzo: TikWM no mostró el enlace de descarga dentro del tiempo límite.');
      const absolute = new URL(href, PAGE_URL).href;
      if (!isAllowedDownload(absolute, expectedId)) throw new Error('Tikorgzo devolvió un CDN no permitido o un enlace que no coincide con el ID del video.');
      console.log(`[tiktok-tikorgzo] download link extracted; id=${expectedId || 'unknown'}; cookies=${cookies.length ? 'yes' : 'no'}`);
      return { id: expectedId, variants: [{ width: null, height: null, fps: null, bitrate: null, codec: null, source: 'tikorgzo-tikwm-original', original: /_original\.mp4(?:[?#]|$)/i.test(absolute), urls: [absolute] }] };
    } finally {
      if (page) await page.close().catch(() => {});
    }
  };
  const task = browserQueue.then(run, run);
  browserQueue = task.catch(() => {});
  return task;
}

module.exports = { pickLink, request, geminiDiagnose, isAllowedDownload, cookiePairs, PAGE_URL, getPersistentContext };
