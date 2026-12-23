'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const q = require('../src/tiktokQuality');
const tikwm = require('../src/tiktokTikwmOriginal');
const v = (fps, bitrate, w = 1080, h = 1920, extra = {}) => ({ width: w, height: h, fps, bitrate, ...extra });
const wins = (a, b) => assert.ok(q.compare(a, b) < 0);

test('balancea fps y bitrate', () => {
  wins(v(60, 7.5e6), v(30, 8e6));
  wins(v(30, 9.7e6), v(60, 1.2e6));
});
test('límites por resolución y marca de agua', () => {
  wins(v(60, 5e6, 2160, 3840), v(120, 9e6, 2160, 3840));
  wins(v(120, 9e6), v(30, 9e6));
  wins(v(30, 1e6), v(30, 9e6, 1080, 1920, { source: 'mobile-download_addr' }));
});
test('las cookies no salen de TikTok', () => {
  const h = { Cookie: 'a=1' };
  assert.equal(q.headersFor('https://v16.tokcdn.com/x.mp4', h).Cookie, undefined);
  assert.equal(q.headersFor('https://v16.tiktokcdn.com/x.mp4', h).Cookie, 'a=1');
});
test('usa la clave de desarrollador con su cabecera y cae a la pública', async (t) => {
  process.env.TIKTOK_TIKWM_API_KEY = 'k';
  t.after(() => { delete process.env.TIKTOK_TIKWM_API_KEY; });
  const calls = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    calls.push([url.hostname, opts.headers['x-tikwmapi-key']]);
    if (url.hostname === 'api.tikwmapi.com') return { ok: false, status: 401 };
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { id: '1234567890123456789', hdplay: '/v.mp4' } }) };
  });
  await tikwm.request('https://www.tiktok.com/@a/video/1234567890123456789');
  assert.deepEqual(calls, [['api.tikwmapi.com', 'k'], ['www.tikwm.com', undefined]]);
});
