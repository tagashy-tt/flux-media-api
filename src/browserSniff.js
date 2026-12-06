'use strict';
/**
 * browserSniff.js — último recurso para páginas que solo muestran el video con JavaScript o que bloquean al servidor (Cloudflare):
 * abre la página en Chromium (headless), pasa el desafío, pulsa "play" si hace falta y captura la dirección real del video
 * (.m3u8 / .mpd / .mp4 / .webm) que pide el reproductor.
 *
 * Seguridad: cada petición del navegador pasa por assertPublicUrl (nada de redes internas). Una sola página a la vez (RAM).
 * BROWSER_SNIFF=off lo desactiva. CHROMIUM_PATH cambia la ruta del navegador.
 */
const fs = require('fs');

const MEDIA = /\.(m3u8|mpd|mp4|m4v|webm|mov|mp3|m4a)(\?|#|$)/i;
const AD = /(doubleclick|googlesyndication|adservice|adsystem|popads|exoclick|juicyads|propeller|taboola|outbrain|analytics|googletagmanager|facebook\.net|histats|clarity\.ms)/i;
const PLAY = ['.jw-icon-display', '.vjs-big-play-button', '.plyr__control--overlaid', '.ytp-large-play-button', 'button[class*="play" i]', '[class*="play-button" i]', '[class*="playbutton" i]', '[aria-label*="play" i]', '[title*="play" i]', '.play', '#play', 'video'];

const enabled = () => !/^(off|false|0)$/i.test(String(process.env.BROWSER_SNIFF || '')) && !!chromePath();
function chromePath() {
  const cands = [process.env.CHROMIUM_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean);
  return cands.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || null;
}
const pw = () => { try { return require('playwright-core'); } catch { return require('playwright'); } };

let browserP = null; let idle = null; let queue = Promise.resolve();
async function getBrowser() {
  clearTimeout(idle);
  if (!browserP) {
    const { chromium } = pw();
    browserP = chromium.launch({ headless: true, executablePath: chromePath() || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-blink-features=AutomationControlled'] })
      .then((b) => { b.on('disconnected', () => { browserP = null; }); return b; })
      .catch((e) => { browserP = null; throw e; });
  }
  return browserP;
}
function scheduleClose() { clearTimeout(idle); idle = setTimeout(async () => { const p = browserP; browserP = null; try { (await p)?.close(); } catch { /* ya cerrado */ } }, 60_000); idle.unref?.(); }

/** → { candidates: [{url, kind, source:'browser'}], pageUrl, referer, userAgent, cookie } o lanza. */
function sniff(url, { timeoutMs = 40_000, web } = {}) {
  const run = async () => {
    if (!enabled()) throw new Error('browser sniff disabled or Chromium missing');
    web = web || require('./webMedia');
    const browser = await getBrowser();
    const ua = web.UA.replace('Chrome/124.0', 'Chrome/131.0.0.0');
    const ctx = await browser.newContext({ userAgent: ua, viewport: { width: 1280, height: 720 }, locale: 'en-US', ignoreHTTPSErrors: true });
    const hostOk = new Map();
    const safe = async (u) => { const h = new URL(u).hostname; const hit = hostOk.get(h); if (hit !== undefined) return hit; let ok = true; try { await web.assertPublicUrl(u); } catch { ok = false; } hostOk.set(h, ok); return ok; };
    const found = []; const seen = new Set();
    await ctx.route('**/*', async (route) => {
      const req = route.request(); const u = req.url();
      try {
        if (!/^https?:/i.test(u)) return route.continue();
        if (!(await safe(u))) return route.abort();
        if (AD.test(u)) return route.abort();
        if (MEDIA.test(u.split('#')[0]) && !seen.has(u)) { seen.add(u); found.push({ url: u, kind: web.kindOf(u), source: 'browser' }); }
        const t = req.resourceType();
        if (t === 'image' || t === 'font' || t === 'media') return route.abort(); // la URL ya quedó anotada; no se descarga
        return route.continue();
      } catch { try { await route.abort(); } catch { /* cerrado */ } }
    });
    const page = await ctx.newPage();
    const deadline = Date.now() + timeoutMs;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(30_000, timeoutMs) }).catch(() => {});
      // Desafío de Cloudflare: esperar a que cambie el título
      for (let i = 0; i < 12 && /just a moment|attention required|un momento/i.test(await page.title().catch(() => '')); i++) await page.waitForTimeout(1000);
      let tries = 0;
      while (!found.length && Date.now() < deadline && tries < 6) {
        await page.waitForTimeout(tries === 0 ? 2500 : 1800);
        if (found.length) break;
        // pulsar "play" en la página y en sus reproductores incrustados
        for (const f of page.frames()) {
          for (const sel of PLAY) { try { const el = await f.$(sel); if (el) { await el.click({ timeout: 800, force: true }).catch(() => {}); break; } } catch { /* siguiente */ } }
        }
        tries += 1;
      }
      await page.waitForTimeout(found.length ? 800 : 0);
      const cookies = await ctx.cookies().catch(() => []);
      const cookie = cookies.filter((c) => { try { return new URL(found[0]?.url || url).hostname.endsWith(c.domain.replace(/^\./, '')); } catch { return false; } }).map((c) => `${c.name}=${c.value}`).join('; ');
      const order = { hls: 0, dash: 1, video: 2, audio: 3 };
      const candidates = found.sort((a, b) => order[a.kind] - order[b.kind]);
      const title = await page.title().catch(() => '');
      const frames = page.frames().length - 1;
      const diag = `título «${String(title).slice(0, 60)}», ${frames} iframes, ${seen.size} medios vistos, ${hostOk.size} hosts${/just a moment|attention required|un momento|moment/i.test(title) ? ' · CLOUDFLARE BLOQUEA (desafío sin resolver)' : ''}`;
      return { candidates, pageUrl: page.url(), referer: page.url(), userAgent: ua, cookie, diag };
    } finally { await ctx.close().catch(() => {}); scheduleClose(); }
  };
  const p = queue.then(run, run); queue = p.catch(() => {}); // una página a la vez
  return p;
}

module.exports = { sniff, enabled, chromePath };
