'use strict';
/**
 * catalog.js — búsqueda por nombre de anime, manga, manhwa y manhua en varias fuentes a la vez.
 *
 *   Anime: AniList + Kitsu + Jikan (MyAnimeList)
 *   Manga / manhwa / manhua: AniList + MangaDex + MangaUpdates + Kitsu + Jikan
 *
 * Los resultados se unen (sin repetidos) y se ordenan por parecido con lo que se buscó.
 * 18+: solo si el chat lo permite, solo la ficha en texto, y NUNCA nada relacionado con menores (ver MINOR).
 */
const core = require('./charcore');

const UA = 'FluxBot/1.0';
const TIMEOUT = 12_000;
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const strip = (h) => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\[\/?[a-z*][^\]]*\]/gi, '').replace(/\n{2,}/g, '\n').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").trim();

// ─── Filtro de seguridad ─────────────────────────────────────────────────────
// Se aplica a TODO resultado 18+ (título, nombres alternativos, géneros, etiquetas y sinopsis completa) y a la búsqueda.
// Ante la duda se descarta.
const BANNED = /\b(loli\w*|shota\w*|toddlercon|pedo\w*)\b/i;
const MINOR = /\b(loli\w*|shota\w*|toddler\w*|pedo\w*|kodomo\w*|child\w*|kids?|underage\w*|minors?|elementary|primary school|middle[ -]?school\w*|junior high|high[ -]?school\w*|school\w*|students?|classmates?|teen\w*|youth|young (girl|boy)s?|little (girl|boy|sister|brother)s?|(1[0-7]|[1-9])[ -]?(year|yr)s?[ -]?old|jk|jc|gakuen|kou?sei|shougakusei|chuu?gakusei|ni[ñn][oa]s?|menor(es)?|colegi\w*|escola\w*|secundaria|preparatoria)\b/i;
const MINOR_CJK = /ロリ|ショタ|幼|小学|中学|高校|学生|学園|초등|중학|고등|학생|학원|萝莉|蘿莉|正太|校园|校園/;

const minor = (t) => MINOR.test(t) || MINOR_CJK.test(t);
const forbiddenQuery = (q, adult) => BANNED.test(q) || /ロリ|ショタ|萝莉|蘿莉|正太/.test(q) || (adult && minor(q));
function isSafe(item) {
  const blob = [item.title, ...(item.alt || []), item.genres, ...(item.tags || []), item.fullAbout].join(' \n ');
  if (BANNED.test(blob)) return false;
  if (item.adult && !(item.tags || []).length && !item.genres) return false; // +18 sin nada que revisar: fuera
  return !(item.adult && minor(blob));
}

// ─── Fuentes ─────────────────────────────────────────────────────────────────

async function getJson(fetchImpl, url, opts = {}) {
  const r = await fetchImpl(url, { ...opts, headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
const ORIGIN_TYPE = { KR: 'Manhwa', CN: 'Manhua', TW: 'Manhua', JP: 'Manga' };

function item(o) {
  const about = strip(o.about);
  return { alt: [], tags: [], genres: '', status: '', year: '', size: '', score: '', studio: '', image: null, link: null, adult: false, popularity: 0, ...o, about: clip(about, 380), fullAbout: about };
}

const SOURCES = {
  async anilist(f, q, type, adult) {
    const query = `query($q:String,$t:MediaType){Page(page:1,perPage:15){media(search:$q,type:$t${adult ? '' : ',isAdult:false'},sort:SEARCH_MATCH){isAdult title{romaji english native} synonyms format status episodes chapters volumes seasonYear startDate{year} countryOfOrigin averageScore popularity genres tags{name} description(asHtml:false) coverImage{extraLarge large} siteUrl studios(isMain:true){nodes{name}}}}}`;
    const j = await getJson(f, 'https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables: { q, t: type } }) });
    return (j.data?.Page?.media || []).map((m) => item({
      source: 'AniList', title: m.title.romaji || m.title.english, english: m.title.english || '', alt: [m.title.english, m.title.native, ...(m.synonyms || [])].filter(Boolean),
      type: type === 'MANGA' ? (m.format === 'NOVEL' ? 'Novel' : ORIGIN_TYPE[m.countryOfOrigin] || 'Manga') : (m.format || 'Anime').replace(/_/g, ' '),
      status: String(m.status || '').replace(/_/g, ' ').toLowerCase(), year: m.seasonYear || m.startDate?.year || '',
      size: type === 'MANGA' ? (m.chapters ? `${m.chapters} chapters` : m.volumes ? `${m.volumes} volumes` : '') : (m.episodes ? `${m.episodes} episodes` : ''),
      score: m.averageScore ? `${m.averageScore}/100` : '', genres: (m.genres || []).slice(0, 5).join(', '), tags: [...(m.genres || []), ...(m.tags || []).map((t) => t.name)],
      studio: m.studios?.nodes?.[0]?.name || '', about: m.description, image: m.coverImage?.extraLarge || m.coverImage?.large, link: m.siteUrl, adult: !!m.isAdult, popularity: m.popularity || 0,
    }));
  },
  async mangadex(f, q, type, adult) {
    if (type !== 'MANGA') return [];
    const ratings = ['safe', 'suggestive', ...(adult ? ['erotica', 'pornographic'] : [])].map((r) => `&contentRating[]=${r}`).join('');
    const j = await getJson(f, `https://api.mangadex.org/manga?title=${encodeURIComponent(q)}&limit=15&includes[]=cover_art${ratings}&order[relevance]=desc`);
    return (j.data || []).map((m) => {
      const a = m.attributes || {};
      const titles = [a.title?.en, ...Object.values(a.title || {}), ...(a.altTitles || []).flatMap((t) => Object.values(t))].filter(Boolean);
      const cover = (m.relationships || []).find((r) => r.type === 'cover_art')?.attributes?.fileName;
      const isAdult = ['erotica', 'pornographic'].includes(a.contentRating);
      const tagNames = (a.tags || []).map((t) => t.attributes?.name?.en).filter(Boolean);
      return item({
        source: 'MangaDex', title: titles[0] || '?', alt: titles.slice(1, 25), type: { ko: 'Manhwa', zh: 'Manhua', 'zh-hk': 'Manhua', ja: 'Manga' }[a.originalLanguage] || 'Manga',
        status: a.status || '', year: a.year || '', size: a.lastChapter ? `${a.lastChapter} chapters` : '', genres: (a.tags || []).filter((t) => t.attributes?.group === 'genre').slice(0, 5).map((t) => t.attributes.name.en).join(', '),
        tags: tagNames, about: a.description?.es || a.description?.en || '', image: cover ? `https://uploads.mangadex.org/covers/${m.id}/${cover}.512.jpg` : null,
        link: `https://mangadex.org/title/${m.id}`, adult: isAdult,
      });
    });
  },
  async mangaupdates(f, q, type, adult) {
    if (type !== 'MANGA') return [];
    const j = await getJson(f, 'https://api.mangaupdates.com/v1/series/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ search: q, perpage: 15 }) });
    return (j.results || []).map(({ record: r = {}, hit_title: hit }) => {
      const genres = (r.genres || []).map((g) => g.genre).filter(Boolean);
      return item({
        source: 'MangaUpdates', title: strip(r.title) || '?', alt: hit ? [strip(hit)] : [], type: r.type || 'Manga', year: String(r.year || '').slice(0, 4), score: r.bayesian_rating ? `${r.bayesian_rating}/10` : '',
        genres: genres.slice(0, 5).join(', '), tags: genres, about: r.description, image: r.image?.url?.original || null, link: r.url || null, adult: genres.some((g) => /^(adult|hentai|smut)$/i.test(g)),
      });
    });
  },
  async kitsu(f, q, type) {
    const j = await getJson(f, `https://kitsu.io/api/edge/${type === 'MANGA' ? 'manga' : 'anime'}?filter[text]=${encodeURIComponent(q)}&page[limit]=10`, { headers: { Accept: 'application/vnd.api+json' } });
    return (j.data || []).map(({ attributes: m = {} }) => item({
      source: 'Kitsu', title: m.titles?.en_jp || m.canonicalTitle, english: m.titles?.en || '', alt: [m.titles?.en, m.titles?.ja_jp, m.canonicalTitle, ...(m.abbreviatedTitles || [])].filter(Boolean),
      type: type === 'MANGA' ? ({ manhwa: 'Manhwa', manhua: 'Manhua', novel: 'Novel' }[m.subtype] || 'Manga') : String(m.subtype || 'Anime').toUpperCase(),
      status: m.status || '', year: String(m.startDate || '').slice(0, 4), size: m.episodeCount ? `${m.episodeCount} episodes` : m.chapterCount ? `${m.chapterCount} chapters` : '',
      score: m.averageRating ? `${Math.round(m.averageRating)}/100` : '', about: m.synopsis, image: m.posterImage?.large || m.posterImage?.original || null,
      link: `https://kitsu.io/${type === 'MANGA' ? 'manga' : 'anime'}/${m.slug}`, adult: !!m.nsfw || m.ageRating === 'R18', popularity: m.userCount || 0,
    }));
  },
  async jikan(f, q, type, adult) {
    const j = await getJson(f, `https://api.jikan.moe/v4/${type === 'MANGA' ? 'manga' : 'anime'}?q=${encodeURIComponent(q)}&limit=10${adult ? '' : '&sfw=true'}`);
    return (j.data || []).map((m) => {
      const genres = [...(m.genres || []), ...(m.explicit_genres || []), ...(m.themes || [])].map((g) => g.name);
      return item({
        source: 'MyAnimeList', title: m.title, english: m.title_english || '', alt: [m.title_english, m.title_japanese, ...(m.title_synonyms || [])].filter(Boolean), type: m.type || (type === 'MANGA' ? 'Manga' : 'Anime'),
        status: String(m.status || '').toLowerCase(), year: m.year || m.published?.prop?.from?.year || m.aired?.prop?.from?.year || '', size: m.episodes ? `${m.episodes} episodes` : m.chapters ? `${m.chapters} chapters` : '',
        score: m.score ? `${m.score}/10` : '', genres: genres.slice(0, 5).join(', '), tags: genres, studio: m.studios?.[0]?.name || '', about: m.synopsis, image: m.images?.jpg?.large_image_url, link: m.url,
        adult: genres.some((g) => /hentai|erotica/i.test(g)) || /^rx/i.test(m.rating || ''), popularity: m.members || 0,
      });
    });
  },
};

// ─── Unir y ordenar ──────────────────────────────────────────────────────────

const keyOf = (t) => core.fold(t).replace(/ /g, '');
const family = (t) => (/novel/i.test(t) ? 'novel' : 'main');

/** Une resultados repetidos (mismo título o alternativo). Si cualquier fuente lo marca 18+, queda como 18+. */
function merge(lists) {
  const out = []; const index = new Map();
  lists.forEach((list) => list.forEach((it, position) => {
    const keys = [it.title, it.english, ...(it.alt || []).slice(0, 6)].map(keyOf).filter((k) => k.length >= 3).map((k) => `${family(it.type)}|${k}`);
    const main = keys[0];
    const found = index.get(main) ?? keys.map((k) => index.get(k)).find((i) => i !== undefined && (!it.year || !out[i].year || Math.abs(out[i].year - it.year) <= 1));
    if (found === undefined) {
      keys.forEach((k) => { if (!index.has(k)) index.set(k, out.length); });
      out.push({ ...it, position });
      return;
    }
    const base = out[found];
    base.adult ||= it.adult;
    base.position = Math.min(base.position, position);
    base.tags = [...base.tags, ...it.tags];
    base.alt = [...new Set([...base.alt, it.title, ...it.alt])];
    base.fullAbout = `${base.fullAbout}\n${it.fullAbout}`;
    for (const f of ['english', 'status', 'year', 'size', 'score', 'genres', 'studio', 'about', 'image', 'link']) base[f] ||= it[f];
    keys.forEach((k) => { if (!index.has(k)) index.set(k, found); });
  }));
  return out;
}

const SEASON = /\([^)]*\)|\b(season|temporada|part|parte)\s*\d+\b|\b\d+(st|nd|rd|th) season\b/gi;
// Parecido del nombre, contando también lo escrito sin "season 2" y similares.
const matchScore = (q, x) => {
  const names = [x.title, x.english, ...(x.alt || [])].filter(Boolean);
  const bare = String(q).replace(SEASON, ' ').replace(/\s+/g, ' ').trim();
  return Math.max(core.score(q, names), bare && bare !== q ? core.score(bare, names) - 2 : 0);
};

function sortResults(q, items, origin, onlyAdult = false) {
  const total = (x) => {
    const s = matchScore(q, x);
    // El nombre exacto pesa más que la popularidad; el tipo pedido (/manhwa) solo cuenta de lleno si el nombre se parece.
    return s + (s >= 94 ? 35 : 0) + Math.max(0, 25 - x.position * 3) + Math.min(15, Math.log10(x.popularity + 1) * 3) + (origin && x.type === origin ? (s >= 60 ? 40 : 10) : 0) - (x.adult && !onlyAdult ? 12 : 0);
  };
  return items.map((x) => ({ x, t: total(x) })).sort((a, b) => b.t - a.t).map((a) => a.x);
}

/** Lo escrito sin lo que no es parte del nombre: comillas, "manhwa"/"anime" sueltos y "capítulo 12". */
function cleanQuery(q) {
  const s = String(q || '').replace(/["“”«»]+/g, ' ')
    .replace(/(^|\s)(chapter|chap|cap[ií]tulo|cap|episode|episodio|ep)\.? ?#?\d+(\.\d+)?(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const KIND = '(?:manhwa|manwha|manhua|manga|anime|webtoon|c[oó]mic)';
  const t = s.replace(new RegExp(`^(?:(?:el|la|the) )?${KIND}(?: (?:de|of|called|llamado))? (?=\\S)`, 'i'), '').replace(new RegExp(` ${KIND}$`, 'i'), '').trim();
  return t || s || String(q || '').trim();
}

/** Versiones más simples de lo buscado, por si no hay resultados con el texto completo. */
function simpler(q) {
  const clean = q.replace(/\([^)]*\)|\b(season|temporada|part|parte)\s*\d+\b|\b\d+(st|nd|rd|th) season\b/gi, ' ').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const words = clean.split(' ');
  return [...new Set([clean, words.length > 3 ? words.slice(0, -1).join(' ') : '', words.length > 4 ? words.slice(0, 3).join(' ') : ''])].filter((x) => x && x.toLowerCase() !== q.toLowerCase());
}

/**
 * Busca por nombre. type: 'ANIME' | 'MANGA' · adult: permitir 18+ · onlyAdult: solo 18+ · origin: 'Manhwa' | 'Manhua' (van primero).
 * Devuelve { results, failed } (failed = ninguna fuente respondió).
 */
async function search(raw, { type = 'MANGA', adult = false, onlyAdult = false, origin = null, fetchImpl = fetch } = {}) {
  const allowAdult = adult || onlyAdult;
  const q = cleanQuery(raw);
  let answered = false;
  let found = []; // lo reunido hasta ahora
  for (const text of [q, ...simpler(q)]) {
    const settled = await Promise.allSettled(Object.entries(SOURCES).map(async ([name, fn]) => {
      try { return await fn(fetchImpl, text, type, allowAdult); } catch (e) { console.warn(`[catalog] ${name}: ${e.message}`); throw e; }
    }));
    const lists = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    answered ||= lists.length > 0;
    found = [...found, lists];
    // Si nada de lo encontrado se parece al nombre, se prueba también con una versión más simple y se juntan.
    const results = merge(found.flat()).filter(isSafe).filter((x) => (onlyAdult ? x.adult : allowAdult || !x.adult));
    if (results.some((x) => matchScore(q, x) >= 62)) return { results: finish(q, results, origin, onlyAdult), failed: false };
  }
  const rest = merge(found.flat()).filter(isSafe).filter((x) => (onlyAdult ? x.adult : allowAdult || !x.adult));
  return rest.length ? { results: finish(q, rest, origin, onlyAdult), failed: false } : { results: [], failed: !answered };
}

function finish(q, results, origin, onlyAdult) {
  return sortResults(q, results, origin, onlyAdult).slice(0, 10)
    // 18+: sin imagen, y sin enlaces a sitios de lectura (solo la ficha de AniList / MangaUpdates)
    .map((x) => (x.adult ? { ...x, image: null, link: /anilist\.co|mangaupdates\.com/i.test(x.link || '') ? x.link : null } : x))
    .map((x) => (x.english && keyOf(x.english) === keyOf(x.title) ? { ...x, english: '' } : x));
}

/** Prueba rápida al arrancar: deja en el registro qué fuentes responden desde el servidor. */
async function selfTest({ fetchImpl = fetch } = {}) {
  const report = await Promise.all(Object.entries(SOURCES).map(async ([name, fn]) => {
    try { return `${name} ${(await fn(fetchImpl, 'Solo Leveling', 'MANGA', false)).length}`; } catch (e) { return `${name} ✗ (${e.message})`; }
  }));
  console.log(`[catalog] fuentes de manga: ${report.join(' · ')}`);
}

module.exports = { selfTest, search, merge, isSafe, forbiddenQuery, sortResults, simpler, cleanQuery, SOURCES };
