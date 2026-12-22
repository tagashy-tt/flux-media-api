'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
const patchRoot = __dirname;

function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }
function writeBackup(rel, content) {
  const file = path.join(root, rel);
  const backup = `${file}.bak-flux-fix`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  fs.writeFileSync(file, content);
}
function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label}: expected one match, found ${count}; no changes written for this file`);
  return source.replace(before, after);
}
function applyFile(rel, transform) {
  const before = read(rel);
  const after = transform(before);
  if (after !== before) writeBackup(rel, after);
  console.log(`[patch] ${rel}: ${after === before ? 'already patched' : 'updated (backup saved)'}`);
}

applyFile('package.json', source => {
  const pkg = JSON.parse(source);
  pkg.dependencies ||= {};
  if (pkg.dependencies['@tobyg74/tiktok-api-dl'] === '1.4.0') return source;
  pkg.dependencies['@tobyg74/tiktok-api-dl'] = '1.4.0';
  return `${JSON.stringify(pkg, null, 2)}\n`;
});

applyFile('Dockerfile', source => {
  if (source.includes('npx playwright install chromium')) return source;
  return replaceOnce(source, 'RUN npm install --omit=dev\n', 'RUN npm install --omit=dev \\\n    && npx playwright install chromium\n', 'Dockerfile Playwright install');
});

const igAddition = String.raw`// Instagram ha empezado a rechazar la consulta GraphQL anónima antigua (HTTP 403 / execution error).
// La página pública ahora incluye el objeto Polaris xig_polaris_media; usamos ese contenido sin
// depender de un doc_id persistido que Instagram puede retirar o bloquear.
function parseJsonValueAfter(html, marker) {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('{', at + marker.length);
  if (start < 0) return null;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function polarisNodeFromHtml(html) {
  const root = parseJsonValueAfter(html, '"xig_polaris_media"') ||
    parseJsonValueAfter(html, 'xig_polaris_media');
  if (root) {
    const node = root.if_not_gated_logged_out || root.media || root;
    if (node && typeof node === 'object') return node;
  }
  const legacy = parseJsonValueAfter(html, 'window._sharedData =');
  return legacy?.entry_data?.PostPage?.[0]?.graphql?.shortcode_media || null;
}

async function viaPublicPage(code, cookies) {
  const headers = {
    'User-Agent': UA_WEB,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none',
    Referer: 'https://www.instagram.com/'
  };
  if (cookies) {
    try { headers.Cookie = cookieHeader(cookies).cookie; } catch { /* continue anonymously */ }
  }
  const response = await fetch('https://www.instagram.com/p/' + code + '/', {
    headers, redirect: 'follow', signal: AbortSignal.timeout(18000)
  });
  if (!response.ok) throw new Error('ig-page HTTP ' + response.status);
  const html = await response.text();
  const node = polarisNodeFromHtml(html);
  if (!node) throw new Error('ig-page sin xig_polaris_media (publicación privada, bloqueada o login requerido)');
  const items = itemsFrom(node);
  if (!items.length) throw new Error('ig-page sin medios reconocidos en Polaris');
  items.meta = metaOf(node);
  console.log('[igFast] Polaris público OK: ' + items.length + ' medio(s), ' + items.filter(x => x.kind === 'video').length + ' vídeo(s)');
  return items;
}

`;

applyFile('src/igFast.js', source => {
  if (!source.includes('consulta GraphQL pública (xdt_shortcode_media)')) {
    if (source.includes('function viaPublicPage(code, cookies)')) return source;
    throw new Error('igFast.js: unknown source version');
  }
  let out = source.replace(
    ' *   2. Sin sesión: consulta GraphQL pública (xdt_shortcode_media) — puede fallar si Instagram rota el doc_id (IG_DOC_ID).',
    ' *   2. Sin sesión: lee xig_polaris_media.if_not_gated_logged_out desde la página pública; GraphQL antiguo queda como respaldo.'
  );
  out = replaceOnce(out, 'async function extract(url, cookies) {', `${igAddition}async function extract(url, cookies) {`, 'igFast Polaris insertion');
  out = replaceOnce(out,
    '  try { return await viaGraphql(code); } catch (e) { errs.push(e.message); }',
    '  try { return await viaPublicPage(code, cookies || null); } catch (e) { errs.push(e.message); }\n  try { return await viaGraphql(code); } catch (e) { errs.push(e.message); }',
    'igFast public page fallback'
  );
  out = replaceOnce(out,
    'module.exports = { extract, shortcodeOf, mediaId, itemsFrom, parseDash };',
    'module.exports = { extract, shortcodeOf, mediaId, itemsFrom, parseDash, polarisNodeFromHtml, parseJsonValueAfter };',
    'igFast exports'
  );
  return out;
});

applyFile('src/server.js', source => {
  if (source.includes("require('./tiktokToby').resolve(url)")) return source;
  let out = replaceOnce(source,
    `  let r;\n  try { r = await require('./tiktokFast').resolve(url); }\n  catch (e) { console.warn('[tiktok-fast]', String(e.message).slice(0, 160)); r = await require('./tiktokApis').resolve(url); }`,
    `  // Toby se prueba junto al extractor oficial; ffprobe verifica cada candidato antes de elegir.\n  let tobyCandidates = [];\n  try { tobyCandidates = await require('./tiktokToby').resolve(url); }\n  catch (e) { console.warn('[tiktok-toby] no disponible:', String(e.message).slice(0, 160)); }\n  let r = null;\n  try { r = await require('./tiktokFast').resolve(url); }\n  catch (e) { console.warn('[tiktok-fast]', String(e.message).slice(0, 160)); }\n  if (!r && tobyCandidates.length) r = { via: 'tiktok-toby', video: tobyCandidates.map(x => x.url), variants: [], headers: {} };
  if (!r) r = await require('./tiktokApis').resolve(url);`,
    'server TikTok provider block'
  );
  out = replaceOnce(out, '  const enriched = [];', '  const enriched = [...tobyCandidates];', 'server Toby candidates');
  out = replaceOnce(out,
    `      const probe = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,codec_name', '-of', 'json', temp], 15000);\n      const stream = JSON.parse(probe.stdout || '{}').streams?.[0] || {};`,
    `      const probe = await runCommand('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,r_frame_rate,codec_name,bit_rate:format=size,bit_rate', '-of', 'json', temp], 15000);\n      const probeJson = JSON.parse(probe.stdout || '{}');\n      const stream = probeJson.streams?.find(s => s.width && s.height) || {};\n      const format = probeJson.format || {};`,
    'server ffprobe metadata'
  );
  out = replaceOnce(out,
    '      const score = width * height * 1000 + fps;',
    '      const bitrate = Number(stream.bit_rate || format.bit_rate || candidate.bitrate || 0);\n      const size = Number(format.size || 0);\n      const score = width * height * 1_000_000 + fps * 10_000 + bitrate + Math.min(size, 100_000_000) / 100;',
    'server quality score'
  );
  out = replaceOnce(out,
    '      // No seguir descargando si ya se verificó la resolución superior del perfil (2160p).\n      if (width >= 2160 && fps <= 60.5) break;\n',
    '',
    'server early 4K exit'
  );
  return out;
});

const helper = path.join(root, 'src/tiktokToby.js');
const helperSource = fs.readFileSync(path.join(patchRoot, 'src/tiktokToby.js'), 'utf8');
if (!fs.existsSync(helper)) fs.writeFileSync(helper, helperSource);
console.log(`[patch] src/tiktokToby.js: ${fs.existsSync(helper) ? 'present' : 'created'}`);
for (const name of ['tiktokToby.test.js', 'igFast.test.js']) {
  const source = fs.readFileSync(path.join(patchRoot, 'test', name), 'utf8');
  const dest = path.join(root, 'test', name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) fs.writeFileSync(dest, source);
}
console.log('[patch] tests copied when missing. Review backups before committing.');
