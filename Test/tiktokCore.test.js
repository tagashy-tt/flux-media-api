'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/tiktokCore');
const item = {
  id: '1234567890123456789', desc: 'Flux Core fixture',
  author: { uniqueId: 'creator', nickname: 'Creator' },
  video: { width: 720, height: 1280, bitrateInfo: [
    { Bitrate: 9000000, CodecType: 'h265', FPS: 60, PlayAddr: { Width: 2160, Height: 3840, UrlList: ['https://cdn.test/4k.mp4'] } },
    { Bitrate: 3000000, CodecType: 'h264', FPS: 30, PlayAddr: { Width: 1080, Height: 1920, UrlList: ['https://cdn.test/1080.mp4'] } }
  ], playAddr: { UrlList: ['https://cdn.test/fallback.mp4'] } },
  stats: { playCount: 100, diggCount: 10 }
};

test('extracts itemStruct from public page universal state', () => {
  const html = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: item } } } })}</script>`;
  assert.equal(core.itemFromHtml(html).id, item.id);
});
test('extracts SIGI_STATE item when universal state is absent', () => {
  const html = `<script id="SIGI_STATE">${JSON.stringify({ ItemModule: { [item.id]: item } })}</script>`;
  assert.equal(core.itemFromHtml(html).author.uniqueId, 'creator');
});
test('collects official bitrate variants and fallback URLs with metadata', () => {
  const list = core.candidates(item);
  assert.equal(list.length, 3); assert.equal(list[0].height, 3840);
  assert.equal(list[0].fps, 60); assert.equal(list[0].codec, 'h265');
});
test('ranks by pixel area, then fps and bitrate; removes duplicate URLs', () => {
  const list = core.rankCandidates([
    { url: 'https://cdn.test/a.mp4', width: 1080, height: 1920, fps: 30, bitrate: 100 },
    { url: 'https://cdn.test/b.mp4', width: 2160, height: 3840, fps: 60, bitrate: 200 },
    { url: 'https://cdn.test/a.mp4', width: 1080, height: 1920, fps: 60, bitrate: 300 },
    { url: 'https://cdn.test/bad.mp4', width: 4320, height: 7680, fps: 60 }
  ]);
  assert.deepEqual(list.map(x => x.url), ['https://cdn.test/b.mp4', 'https://cdn.test/a.mp4']);
});
test('rejects non-http candidates and invalid shapes', () => {
  assert.deepEqual(core.rankCandidates([{ url: 'ftp://bad/file.mp4' }, null]), []);
  assert.deepEqual(core.candidates(null), []);
});
test('normalizes public metadata without fabricating quality fields', () => {
  const result = core.normalize(item, 'https://www.tiktok.com/@creator/video/1234567890123456789');
  assert.equal(result.via, 'flux-tiktok-core'); assert.equal(result.video[0], 'https://cdn.test/4k.mp4');
  assert.equal(result.stats.plays, 100); assert.equal(result.variants[0].fps, 60);
});
