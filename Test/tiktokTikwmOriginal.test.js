'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const tikwm = require('../src/tiktokTikwmOriginal');
const id = '7721399422537583893';
const original = `https://v16.tokcdn.com/a/b/${id}_original.mp4`;

test('accepts only a matching original tokcdn URL returned by TikWM', () => {
  assert.equal(tikwm.safeOriginalFrom({ video: original }, id), original);
  assert.equal(tikwm.safeOriginalFrom({ video: original }, '7721399422537583894'), null);
});
test('rejects lookalike hosts and non-original paths', () => {
  assert.equal(tikwm.safeOriginalFrom({ video: original.replace('v16.tokcdn.com', 'tokcdn.com.evil.test') }, id), null);
  assert.equal(tikwm.safeOriginalFrom({ video: original.replace('_original.mp4', '.mp4') }, id), null);
});
test('keeps original candidate ahead of normal HD/play candidates', () => {
  const result = tikwm.normalize({ code: 0, data: { id, hdplay: 'https://cdn.example/hd.mp4', play: 'https://cdn.example/play.mp4' }, original }, id);
  assert.equal(result.variants[0].source, 'tikwm-original-cdn');
  assert.equal(result.variants[1].source, 'tikwm-hd');
  assert.equal(result.variants[2].source, 'tikwm-play');
});
test('accepts ordinary TikWM HD even when original is not exposed', () => {
  const result = tikwm.normalize({ code: 0, data: { id, hdplay: 'https://cdn.example/hd.mp4' } }, id);
  assert.equal(result.variants.length, 1);
  assert.equal(result.variants[0].original, false);
});
test('rejects unsuccessful TikWM responses', () => {
  assert.throws(() => tikwm.normalize({ code: 1, msg: 'blocked' }, id), /blocked/);
});

test('parses only cookies scoped to TikWM and ignores analytics-independent domains', () => {
  const jar = [
    '.tikwm.com\tTRUE\t/\tFALSE\t1999999999\t_ga\tGA1.1.test',
    '.example.com\tTRUE\t/\tFALSE\t1999999999\tsecret\tnope'
  ].join('\n');
  assert.equal(tikwm.parseNetscapeCookies(jar, 'www.tikwm.com'), '_ga=GA1.1.test');
});
test('ignores expired TikWM cookies', () => {
  const jar = '.tikwm.com\tTRUE\t/\tFALSE\t1\told\tvalue';
  assert.equal(tikwm.parseNetscapeCookies(jar, 'www.tikwm.com'), '');
});
