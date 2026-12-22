'use strict';

/**
 * Optional TikTok resolver based on @tobyg74/tiktok-api-dl.
 * v3 (MusicalDown) exposes videoHD/videoSD; v1 is used only when v3
 * cannot provide an HD URL. These are provider-served variants, not proof
 * of byte-for-byte identity with the creator's camera original.
 */

const isHttp = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

function urls(value) {
  if (typeof value === 'string') return isHttp(value) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(urls);
  return [];
}

function normalizeV3(response) {
  if (response?.status !== 'success' || !response.result) return null;
  const data = response.result;
  const images = urls(data.images);
  if (data.type === 'image' || images.length) {
    return { images, candidates: [], music: urls(data.music)[0] || null, via: 'toby-v3' };
  }
  const candidates = [
    ...urls(data.videoHD).map((url) => ({ url, source: 'toby-v3-hd' })),
    ...urls(data.videoSD).map((url) => ({ url, source: 'toby-v3-sd' }))
  ];
  return {
    images: [],
    candidates,
    music: urls(data.music)[0] || null,
    via: 'toby-v3',
    title: data.desc || '',
    author: data.author?.nickname || ''
  };
}

function normalizeV1(response) {
  if (response?.status !== 'success' || !response.result) return null;
  const data = response.result;
  const images = urls(data.images);
  if (data.type === 'image' || images.length) {
    return { images, candidates: [], music: urls(data.music?.playUrl)[0] || null, via: 'toby-v1' };
  }
  const video = data.video || {};
  const candidates = [
    ...urls(video.playAddr).map((url) => ({ url, source: 'toby-v1-play' })),
    ...urls(video.downloadAddr).map((url) => ({ url, source: 'toby-v1-download' }))
  ];
  return {
    images: [],
    candidates,
    music: urls(data.music?.playUrl)[0] || null,
    via: 'toby-v1',
    title: data.desc || '',
    author: data.author?.uniqueId || data.author?.nickname || ''
  };
}

function mergeCandidates(...groups) {
  const seen = new Set();
  return groups.flatMap((group) => group?.candidates || [])
    .filter((candidate) => candidate && isHttp(candidate.url) && !seen.has(candidate.url) && seen.add(candidate.url));
}

async function resolve(url, downloader) {
  let api = downloader;
  if (!api) {
    const loaded = require('@tobyg74/tiktok-api-dl');
    api = (loaded.default || loaded).Downloader;
  }
  if (typeof api !== 'function') throw new Error('Toby TikTok Downloader export is unavailable');

  const errors = [];
  let v3 = null;
  try {
    v3 = normalizeV3(await api(url, { version: 'v3' }));
    if (v3?.images.length) return { ...v3, video: [], candidates: [] };
    // Yoink's documented quality path uses v3 for its HD URL.
    if (v3?.candidates.some((candidate) => candidate.source === 'toby-v3-hd')) {
      return { ...v3, video: v3.candidates.map((candidate) => candidate.url) };
    }
    if (!v3) errors.push('v3 returned no usable result');
  } catch (error) {
    errors.push(`v3: ${String(error.message || error).slice(0, 140)}`);
  }

  let v1 = null;
  try {
    v1 = normalizeV1(await api(url, { version: 'v1' }));
    if (v1?.images.length) return { ...v1, video: [], candidates: [] };
    if (!v1) errors.push('v1 returned no usable result');
  } catch (error) {
    errors.push(`v1: ${String(error.message || error).slice(0, 140)}`);
  }

  const candidates = mergeCandidates(v3, v1);
  if (!candidates.length) throw new Error(`Toby TikTok resolver returned no video URL (${errors.join(' | ') || 'no variants'})`);
  return {
    via: 'toby-v3/v1',
    candidates,
    video: candidates.map((candidate) => candidate.url),
    images: [],
    music: v3?.music || v1?.music || null,
    title: v3?.title || v1?.title || '',
    author: v3?.author || v1?.author || ''
  };
}

module.exports = { resolve, normalizeV3, normalizeV1, mergeCandidates };
