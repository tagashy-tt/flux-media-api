'use strict';
const test = require('node:test');
const assert = require('node:assert');
const o = require('../src/tiktokOriginal');

const aw = { video: { width: 1080, height: 1920,
  bit_rate: [
    { gear_name: 'adapt_2160', is_h265: 1, bit_rate: 20000000, play_addr: { width: 2160, height: 3840, url_list: ['https://cdn.example/a.mp4', 'https://cdn2.example/a.mp4'] } },
    { gear_name: 'adapt_1080', is_h265: 0, bit_rate: 4000000, play_addr: { width: 1080, height: 1920, url_list: ['https://cdn.example/b.mp4'] } } ],
  download_addr: { width: 1080, height: 1920, url_list: ['https://cdn.example/b.mp4', 'ftp://bad'] },
  play_addr: { url_list: ['https://cdn.example/c.mp4'] } } };

test('candidates: junta bit_rate, download_addr y play_addr sin duplicados ni URLs no http', () => {
  const c = o.candidates(aw);
  assert.deepStrictEqual(c.map((x) => x.url), ['https://cdn.example/a.mp4', 'https://cdn2.example/a.mp4', 'https://cdn.example/b.mp4', 'https://cdn.example/c.mp4']);
  assert.strictEqual(c[0].height, 3840); assert.strictEqual(c[0].codec, 'h265'); assert.strictEqual(c[0].bitrate, 20000000);
});
test('candidates conserva fps y gear de bit_rate cuando están disponibles', () => {
  const aw = { video: { bit_rate: [{ fps: 60, gear_name: 'adapt_2160', bit_rate: 8000000, play_addr: { width: 2160, height: 2160, url_list: ['https://cdn.example/2160.mp4'] } }] } };
  const c = o.candidates(aw)[0];
  assert.strictEqual(c.fps, 60);
  assert.strictEqual(c.gear, 'adapt_2160');
  assert.strictEqual(c.bitrate, 8000000);
});

test('toVariants agrupa urls por variante', () => {
  const v = o.toVariants(o.candidates(aw));
  assert.strictEqual(v[0].urls.length, 2); assert.strictEqual(v[0].source, 'mobile-bit_rate');
});
test('extraVariants nunca lanza y se apaga con TIKTOK_ORIGINAL=0', async () => {
  process.env.TIKTOK_ORIGINAL = '0';
  assert.deepStrictEqual(await o.extraVariants('1'), []);
});
test('candidates sin datos → []', () => assert.deepStrictEqual(o.candidates(null), []));

test('variantsOf (API web) agrupa bitrateInfo con fuente web-api', () => {
  const f = require('../src/tiktokFast');
  const item = { video: { width: 720, height: 1280, bitrateInfo: [{ Bitrate: 3000000, CodecType: 'h264', PlayAddr: { Width: 1080, Height: 1920, UrlList: ['https://cdn.example/x.mp4'] } }] } };
  const v = f.variantsOf(item, 'web-api');
  assert.strictEqual(v[0].source, 'web-api'); assert.strictEqual(v[0].height, 1920);
  assert.deepStrictEqual(f.variantsOf(null, 'web-api'), []);
});
