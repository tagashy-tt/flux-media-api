'use strict';
/**
 * engines.js — motores de reconocimiento por imagen y fichas por nombre (copiados de finder.js del bot de WhatsApp).
 * Los resultados +18 solo salen si la petición lo pide (y su clave puede), en texto y revisados (nunca menores). Variables opcionales: TRACEMOE_KEY, SAUCENAO_KEY, TMDB_KEY.
 */
const catalog = require('./catalog');
const imagesearch = require('./imagesearch');

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const UA = 'FluxBot/1.0';
const strip = (h) => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\n{2,}/g, '\n').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'").trim();

async function getJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.ms || 20_000) });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
  return r.json();
}

// ─── Motores ─────────────────────────────────────────────────────────────────

/** trace.moe: escena de anime. Devuelve el mejor resultado no-adulto o null. */
async function traceMoe(buf, adult = false) {
  const headers = { 'Content-Type': 'image/jpeg' };
  if (process.env.TRACEMOE_KEY) headers['x-trace-key'] = process.env.TRACEMOE_KEY;
  const j = await getJson('https://api.trace.moe/search?anilistInfo&cutBorders', { method: 'POST', headers, body: buf, ms: 25_000 });
  const r = (j.result || []).find(x => adult || !x.anilist?.isAdult);
  if (!r) return null;
  const t = r.anilist?.title || {};
  return {
    kind: 'anime', engine: 'trace.moe', similarity: r.similarity, id: r.anilist?.id,
    title: t.romaji || t.english || t.native || r.filename, english: t.english && t.english !== t.romaji ? t.english : '',
    episode: r.episode, at: r.from, adult: !!r.anilist?.isAdult,
    preview: !r.anilist?.isAdult && r.video ? `${r.video}${r.video.includes('?') ? '&' : '?'}size=m` : null, image: r.anilist?.isAdult ? null : r.image, // de contenido +18 solo se manda texto
  };
}

// Solo estos índices de SauceNAO (todos SFW): 21 Anime, 23 Películas, 24 Series, 36 Madokami, 37 MangaDex
const SAUCE_OK = { 21: 'anime', 23: 'movie', 24: 'series', 36: 'manga', 37: 'manga' };
// Índices de ilustraciones (Danbooru 9, yande.re 12, Gelbooru 25, Konachan 26): solo se usan sus ETIQUETAS (serie/personaje) como texto;
// nunca se envía su imagen ni su enlace. La serie se valida después contra AniList.
const SAUCE_ART = new Set([9, 12, 25, 26]);
async function sauceNao(buf) { // (solo índices SFW)
  if (!process.env.SAUCENAO_KEY) return null;
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/jpeg' }), 'q.jpg');
  const j = await getJson(`https://saucenao.com/search.php?output_type=2&numres=10&db=999&api_key=${encodeURIComponent(process.env.SAUCENAO_KEY)}`, { method: 'POST', body: fd, ms: 20_000 });
  const all = (j.results || []).map(r => ({ r, kind: SAUCE_OK[r.header?.index_id] || (SAUCE_ART.has(r.header?.index_id) ? 'art' : null) })).filter(x => x.kind)
    .sort((a, b) => parseFloat(b.r.header.similarity) - parseFloat(a.r.header.similarity));
  const best = all[0];
  if (!best) return null;
  const d = best.r.data || {};
  if (best.kind === 'art') {
    const series = String(d.material || '').split(',').map(x => x.trim()).filter(x => x && !/^original$/i.test(x))[0];
    if (!series) return null;
    return { kind: 'art', engine: 'SauceNAO', similarity: parseFloat(best.r.header.similarity) / 100, series, character: String(d.characters || '').split(',')[0].trim(), preview: null, image: null };
  }
  return {
    kind: best.kind, engine: 'SauceNAO', similarity: parseFloat(best.r.header.similarity) / 100,
    title: d.source || d.title || d.eng_name || '?', episode: d.part, year: d.year, at: null, preview: null, image: best.r.header.thumbnail,
    link: (d.ext_urls || [])[0] || (d.imdb_id ? `https://www.imdb.com/title/${d.imdb_id}` : null),
  };
}

/** IQDB (gratis, sin clave): busca ilustraciones/key visuals en bases de imágenes. Solo se aceptan resultados clasificados "Safe"
 *  y solo se usan sus etiquetas para deducir la serie y el personaje (texto). */
function parseIqdb(html) {
  const out = [];
  for (const tb of String(html).split(/<table/i).slice(1)) {
    const sim = tb.match(/(\d{1,3}(?:\.\d+)?)%\s*similarity/i); if (!sim) continue;
    if (!/\[\s*Safe\s*\]/i.test(tb)) continue;                 // descarta Ecchi/Explicit/Questionable
    const tags = (tb.match(/(?:alt|title)=["'][^"']*?Tags:\s*([^"']+)["']/i) || [])[1]; if (!tags) continue;
    out.push({ similarity: parseFloat(sim[1]) / 100, tags: tags.trim().split(/\s+/) });
  }
  return out;
}
/** De una lista de tags estilo booru saca { series, character }: la serie es el sufijo "(serie)" más repetido. */
function seriesFromTags(tags) {
  const cnt = {}; let character = '';
  for (const t of tags) { const m = t.match(/^(.+)_\(([^)]+)\)$/); if (m && !/^(cosplay|style|artist|series|meme)$/i.test(m[2])) { cnt[m[2]] = (cnt[m[2]] || 0) + 1; if (!character) character = m[1]; } }
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
  if (top) return { series: top[0].replace(/_/g, ' '), character: character.replace(/_/g, ' ') };
  return null;
}
// IQDB a veces no responde: se le espera poco y, tras 2 fallos seguidos, se deja de consultar 10 minutos.
const IQDB_WAIT_MS = 8_000;
const iqdbDown = { fails: 0, until: 0 };
async function iqdb(buf) {
  if (Date.now() < iqdbDown.until) return null;
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/jpeg' }), 'q.jpg');
  let html;
  try {
    const r = await fetch('https://iqdb.org/', { method: 'POST', body: fd, headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(IQDB_WAIT_MS) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    html = await r.text();
    iqdbDown.fails = 0;
  } catch (error) {
    if (++iqdbDown.fails >= 2) { iqdbDown.until = Date.now() + 10 * 60_000; iqdbDown.fails = 0; console.warn('[finder] IQDB no responde: se salta 10 minutos'); }
    throw error;
  }
  const best = parseIqdb(html).sort((a, b) => b.similarity - a.similarity).map(x => ({ x, s: seriesFromTags(x.tags) })).find(y => y.s);
  if (!best) return null;
  return { kind: 'art', engine: 'IQDB', similarity: best.x.similarity, series: best.s.series, character: best.s.character, preview: null, image: null };
}

/** Confirma el nombre de la serie en AniList (anime y luego manga). Sin coincidencia SFW → null (así no se cuelan títulos dudosos). */
async function resolveSeries(r, adult) {
  const q = String(r.series).replace(/\(.*?\)/g, '').trim();
  for (const type of ['ANIME', 'MANGA']) {
    let m = null;
    try { m = await anilistMedia(q, type, adult); } catch { /* AniList caído */ }
    if (m) return { ...r, kind: type === 'MANGA' ? 'manga' : 'anime', title: m.title, english: m.english, link: m.link, image: m.image, adult: m.adult };
  }
  try { const m = adult ? null : await jikanMedia(q, 'ANIME'); if (m) return { ...r, kind: 'anime', title: m.title, english: m.english, link: m.link, image: m.image }; } catch { /* sin Jikan */ }
  return null;
}

// Similitud mínima para fiarse de cada motor (trace.moe por debajo de ~0.88 casi siempre se equivoca con arte/portadas).
const MIN_SIM = { 'trace.moe': 0.88, SauceNAO: 0.80, IQDB: 0.80 };
const ENGINES = [['trace.moe', traceMoe], ['SauceNAO', sauceNao], ['IQDB', iqdb]];
const CONSENSUS_SIM = 0.80; // parecido con el que un fotograma "vota" por un anime

/** Un resultado 18+ solo se muestra si su ficha de AniList se puede revisar y no tiene nada relacionado con menores. */
async function adultIsSafe(r) {
  try {
    const byId = Number.isInteger(r.id);
    const query = `query(${byId ? '$id:Int' : '$q:String'}){Media(${byId ? 'id:$id' : 'search:$q'}){title{romaji english native} synonyms genres tags{name} description(asHtml:false)}}`;
    const j = await getJson('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables: byId ? { id: r.id } : { q: r.title } }) });
    const m = j.data?.Media;
    if (!m) return false;
    return catalog.isSafe({
      adult: true, title: m.title.romaji || r.title, alt: [r.title, m.title.english, m.title.native, ...(m.synonyms || [])].filter(Boolean),
      genres: (m.genres || []).join(', '), tags: (m.tags || []).map((t) => t.name), fullAbout: strip(m.description),
    });
  } catch { return false; }
}

/** Runs every engine in PARALLEL on each frame. Returns { best (reliable or null), guess (doubtful or null), errs, log }. */
async function identify(frames, { only, adult = false } = {}) {
  const want = only ? [].concat(only) : null;
  let best = null, guess = null; const errs = []; const log = [];
  const votes = new Map(); // anime → en cuántos fotogramas lo vio trace.moe con un parecido aceptable
  const animeKey = (r) => String(r.id || r.title || '').toLowerCase();
  for (let fi = 0; fi < frames.length; fi++) {
    const f = frames[fi];
    const jobs = ENGINES.filter(([name]) => (!want || want.includes(name)) && !(name === 'IQDB' && fi > 0)).map(async ([name, fn]) => {
      try {
        let r = await fn(f, adult);
        if (r?.kind === 'art') r = await resolveSeries(r, adult);
        if (r?.adult && !(adult && await adultIsSafe(r))) r = null;
        if (!r) { log.push(`${name}: no result`); return; }
        log.push(`${name}: ${r.title || r.series} (${Math.round((r.similarity || 0) * 100)}%)`);
        if (name === 'trace.moe' && r.similarity >= CONSENSUS_SIM) {
          const v = votes.get(animeKey(r)) || { count: 0, r };
          v.count++; if (r.similarity > v.r.similarity) v.r = r;
          votes.set(animeKey(r), v);
        }
        if (r.similarity >= MIN_SIM[name]) { if (!best || r.similarity > best.similarity) best = r; }
        else if (!guess || r.similarity > guess.similarity) guess = r;
      } catch (e) { errs.push(`${name}: ${e.message}`); log.push(`${name}: ERROR ${e.message}`); }
    });
    await Promise.all(jobs);
    if (best && best.similarity >= 0.92) break;
    if (fi < frames.length - 1) await new Promise(r => setTimeout(r, 1100)); // trace.moe rate limit
  }
  // Ningún fotograma llegó solo al mínimo, pero el mismo anime salió en dos o más: es fiable.
  const agreed = () => [...votes.values()].filter((v) => v.count >= 2).sort((a, b) => b.count - a.count || b.r.similarity - a.r.similarity)[0];
  if (!best) best = agreed()?.r || null;
  // Edit vertical: se prueba una vez más con la franja central, solo en trace.moe.
  if (!best && frames.length && (!want || want.includes('trace.moe'))) {
    try {
      const band = await imagesearch.centerBand(frames[Math.floor((frames.length - 1) / 2)]);
      if (band) {
        if (frames.length === 1) await new Promise(r => setTimeout(r, 1100));
        let r = await traceMoe(band, adult);
        if (r?.adult && !(adult && await adultIsSafe(r))) r = null;
        if (r) {
          log.push(`trace.moe (centro): ${r.title} (${Math.round((r.similarity || 0) * 100)}%)`);
          if (r.similarity >= MIN_SIM['trace.moe'] || (r.similarity >= CONSENSUS_SIM && votes.has(animeKey(r)))) best = r;
          else if (!guess || r.similarity > guess.similarity) guess = r;
        }
      }
    } catch (e) { log.push(`trace.moe (centro): ERROR ${e.message}`); }
  }
  console.log(`[finder] ${log.join(' | ')}`);
  return { best, guess, errs, log };
}

// ─── Fichas por nombre ───────────────────────────────────────────────────────

async function anilistMedia(q, type, adult = false) {
  const query = `query($q:String,$t:MediaType){Media(search:$q,type:$t${adult ? '' : ',isAdult:false'},sort:SEARCH_MATCH){id isAdult title{romaji english} format status episodes chapters volumes seasonYear countryOfOrigin averageScore genres description(asHtml:false) coverImage{extraLarge large} siteUrl studios(isMain:true){nodes{name}}}}`;
  const j = await getJson('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables: { q, t: type } }) });
  const m = j.data?.Media;
  if (!m) return null;
  const origin = { KR: 'Manhwa', CN: 'Manhua', TW: 'Manhua' }[m.countryOfOrigin];
  return {
    title: m.title.romaji, english: m.title.english && m.title.english !== m.title.romaji ? m.title.english : '',
    type: type === 'MANGA' ? (m.format === 'NOVEL' ? 'Novel' : origin || 'Manga') : (m.format || 'Anime').replace(/_/g, ' '),
    status: String(m.status || '').replace(/_/g, ' ').toLowerCase(), year: m.seasonYear,
    size: type === 'MANGA' ? (m.chapters ? `${m.chapters} chapters` : m.volumes ? `${m.volumes} volumes` : '') : (m.episodes ? `${m.episodes} episodes` : ''),
    score: m.averageScore ? `${m.averageScore}/100` : '', genres: (m.genres || []).slice(0, 5).join(', '), studio: m.studios?.nodes?.[0]?.name,
    about: clip(strip(m.description), 380), image: m.isAdult ? null : (m.coverImage?.extraLarge || m.coverImage?.large), link: m.siteUrl, adult: !!m.isAdult,
  };
}

async function tmdb(q, kind) {
  if (!process.env.TMDB_KEY) return null;
  const k = encodeURIComponent(process.env.TMDB_KEY);
  const j = await getJson(`https://api.themoviedb.org/3/search/${kind}?api_key=${k}&include_adult=false&query=${encodeURIComponent(q)}`);
  const m = j.results?.[0]; if (!m) return null;
  return {
    title: m.title || m.name, english: '', type: kind === 'movie' ? 'Movie' : 'Series', status: '', year: String(m.release_date || m.first_air_date || '').slice(0, 4),
    size: '', score: m.vote_average ? `${m.vote_average.toFixed(1)}/10` : '', genres: '', studio: '', about: clip(m.overview || '', 380),
    image: m.poster_path ? `https://image.tmdb.org/t/p/w500${m.poster_path}` : null, link: `https://www.themoviedb.org/${kind}/${m.id}`,
  };
}
async function tvmaze(q) {
  const m = await getJson(`https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(q)}`).catch(() => null);
  if (!m) return null;
  return {
    title: m.name, english: '', type: 'Series', status: String(m.status || '').toLowerCase(), year: String(m.premiered || '').slice(0, 4), size: '',
    score: m.rating?.average ? `${m.rating.average}/10` : '', genres: (m.genres || []).join(', '), studio: m.network?.name || m.webChannel?.name || '',
    about: clip(strip(m.summary), 380), image: m.image?.original || m.image?.medium, link: m.url,
  };
}
async function wiki(q) {
  const s = await getJson(`https://en.wikipedia.org/w/api.php?action=opensearch&limit=1&format=json&search=${encodeURIComponent(`${q} film`)}`).catch(() => null);
  const title = s?.[1]?.[0]; if (!title) return null;
  const m = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`).catch(() => null);
  if (!m) return null;
  return { title: m.title, english: '', type: 'Movie', status: '', year: '', size: '', score: '', genres: '', studio: '', about: clip(m.extract || '', 380), image: m.originalimage?.source || m.thumbnail?.source, link: m.content_urls?.desktop?.page };
}

// ─── Respaldos sin clave (por si AniList no responde desde el servidor) ─────

async function jikanMedia(q, type) {
  const j = await getJson(`https://api.jikan.moe/v4/${type === 'MANGA' ? 'manga' : 'anime'}?q=${encodeURIComponent(q)}&limit=1&sfw=true`);
  const m = j.data?.[0]; if (!m) return null;
  const origin = type === 'MANGA' ? ({ Manhwa: 'Manhwa', Manhua: 'Manhua' }[m.type] || m.type || 'Manga') : (m.type || 'Anime');
  return {
    title: m.title, english: m.title_english && m.title_english !== m.title ? m.title_english : '', type: origin, status: String(m.status || '').toLowerCase(),
    year: m.year || m.published?.prop?.from?.year || '', size: m.episodes ? `${m.episodes} episodes` : m.chapters ? `${m.chapters} chapters` : '',
    score: m.score ? `${m.score}/10` : '', genres: (m.genres || []).slice(0, 5).map(g => g.name).join(', '), studio: m.studios?.[0]?.name || '',
    about: clip(strip(m.synopsis), 380), image: m.images?.jpg?.large_image_url, link: m.url,
  };
}

async function itunesMovie(q) {
  const j = await getJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=movie&entity=movie&limit=1`);
  const m = j.results?.[0]; if (!m) return null;
  return {
    title: m.trackName, english: '', type: 'Movie', status: '', year: String(m.releaseDate || '').slice(0, 4), size: '', score: '', genres: m.primaryGenreName || '', studio: m.artistName || '',
    about: clip(m.longDescription || m.shortDescription || '', 380), image: (m.artworkUrl100 || '').replace('100x100', '600x600'), link: m.trackViewUrl,
  };
}

/** Prueba cada fuente en orden y devuelve la primera que responda con algo. */
async function firstOf(fns) {
  for (const fn of fns) { try { const r = await fn(); if (r) return r; } catch (e) { console.warn('[finder] fuente falló:', e.message); } }
  return null;
}

module.exports = { identify, anilistMedia, jikanMedia, tmdb, tvmaze, itunesMovie, wiki, firstOf, traceMoe, sauceNao, iqdb };
