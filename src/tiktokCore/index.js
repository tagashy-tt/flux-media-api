'use strict';

/**
 * FLUX TIKTOK CORE — first-party public-page data engine.
 * Reads data exposed by TikTok's public post page. It does not impersonate
 * the mobile app, call third-party download APIs, or bypass access controls.
 */

const isHttp = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

function itemFromHtml(html) {
  if (typeof html !== 'string' || !html) return null;
  for (const id of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE']) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = html.match(new RegExp(`<script[^>]*id=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/script>`, 'i'));
    if (!match) continue;
    try {
      const data = JSON.parse(match[1]);
      if (id === 'SIGI_STATE') {
        const entries = data?.ItemModule;
        const first = entries && Object.values(entries).find((v) => v && typeof v === 'object');
        if (first) return first;
      }
      const scope = data?.__DEFAULT_SCOPE__ || {};
      const direct = scope['webapp.video-detail']?.itemInfo?.itemStruct;
      if (direct) return direct;
      const nested = Object.values(scope).map((v) => v?.itemInfo?.itemStruct).find(Boolean);
      if (nested) return nested;
    } catch { /* Try the next known embedded state container. */ }
  }
  return null;
}

function mediaAddress(addr, fallback = {}) {
  if (!addr || typeof addr !== 'object') return [];
  const width = Number(addr.Width || addr.width || fallback.width) || null;
  const height = Number(addr.Height || addr.height || fallback.height) || null;
  const urls = addr.UrlList || addr.urlList || addr.url_list || [];
  return (Array.isArray(urls) ? urls : []).filter(isHttp).map((url) => ({ url, width, height }));
}

function candidates(item) {
  const video = item?.video || {};
  const list = [];
  const seen = new Set();
  const add = (addr, metadata = {}) => {
    for (const entry of mediaAddress(addr, video)) {
      if (seen.has(entry.url)) continue;
      seen.add(entry.url);
      list.push({ ...entry, fps: Number(metadata.fps) || null,
        bitrate: Number(metadata.bitrate) || null, codec: metadata.codec || null,
        source: metadata.source || 'public-page' });
    }
  };
  for (const variant of (Array.isArray(video.bitrateInfo) ? video.bitrateInfo : [])) {
    const address = variant.PlayAddr || variant.playAddr || variant.PlayAddrStruct || variant.playAddrStruct;
    add(address, { fps: variant.FPS || variant.fps || variant.Fps || address?.FPS,
      bitrate: variant.Bitrate || variant.bitrate,
      codec: variant.CodecType || variant.codecType || variant.codec,
      source: 'public-page-bitrateInfo' });
  }
  for (const [key, address] of [['playAddr', video.playAddr || video.PlayAddr], ['downloadAddr', video.downloadAddr || video.DownloadAddr]]) {
    if (typeof address === 'string' && isHttp(address) && !seen.has(address)) {
      seen.add(address);
      list.push({ url: address, width: Number(video.width) || null, height: Number(video.height) || null,
        fps: null, bitrate: null, codec: null, source: `public-page-${key}` });
    } else add(address, { source: `public-page-${key}` });
  }
  return list;
}

const resolution = (candidate) => (Number(candidate.width) || 0) * (Number(candidate.height) || 0);

function rankCandidates(input, options = {}) {
  const maxShortSide = Number(options.maxShortSide || 2160);
  const maxFps = Number(options.maxFps || 120);
  const unique = new Map();
  for (const candidate of (Array.isArray(input) ? input : [])) {
    if (!candidate || !isHttp(candidate.url)) continue;
    const shortSide = Math.min(Number(candidate.width) || 0, Number(candidate.height) || 0);
    const fps = Number(candidate.fps) || 0;
    if (shortSide > maxShortSide || (fps > maxFps && shortSide > 0)) continue;
    const previous = unique.get(candidate.url);
    if (!previous || resolution(candidate) > resolution(previous)) unique.set(candidate.url, candidate);
  }
  return [...unique.values()].sort((a, b) => resolution(b) - resolution(a) ||
    (Number(b.fps) || 0) - (Number(a.fps) || 0) ||
    (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
}

function normalize(item, pageUrl, cookie = '') {
  const ranked = rankCandidates(candidates(item));
  const images = (item?.imagePost?.images || [])
    .flatMap((image) => image?.imageURL?.urlList || image?.displayImage?.urlList || []).filter(isHttp);
  const id = String(item?.id || (String(pageUrl).match(/\/(?:video|photo)\/(\d{8,})/) || [])[1] || '');
  return {
    via: 'flux-tiktok-core', id: id || null, title: item?.desc || '',
    author: item?.author?.uniqueId || '', nickname: item?.author?.nickname || '',
    duration: Number(item?.video?.duration) || null,
    cover: item?.video?.originCover || item?.video?.cover || item?.video?.dynamicCover || images[0] || null,
    video: images.length ? [] : ranked.map((entry) => entry.url),
    variants: images.length ? [] : ranked, images,
    music: item?.music?.playUrl || null, musicTitle: item?.music?.title || '',
    stats: { plays: item?.stats?.playCount ?? null, likes: item?.stats?.diggCount ?? null,
      comments: item?.stats?.commentCount ?? null, shares: item?.stats?.shareCount ?? null },
    created: Number(item?.createTime) || null,
    headers: { Cookie: cookie, Referer: 'https://www.tiktok.com/' }
  };
}

module.exports = { isHttp, itemFromHtml, mediaAddress, candidates, rankCandidates, normalize };
