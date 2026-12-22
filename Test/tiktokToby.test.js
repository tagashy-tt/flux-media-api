'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { collect } = require('../src/tiktokToby');

test('collects HD TikTok CDN URLs and prioritizes videoHD', () => {
  const out = [];
  collect({ videoHD: 'https://v16.tiktokcdn.com/video.mp4', playAddr: 'https://v16.tiktokcdn.com/standard.mp4' }, 'result', out, new Set());
  assert.equal(out.length, 2);
  assert.match(out[0].source, /videoHD/);
});

test('ignores non-video image and unrelated hosts', () => {
  const out = [];
  collect({ cover: 'https://p16-sign.tiktokcdn.com/cover.jpeg', video: 'https://example.com/file.mp4' }, 'result', out, new Set());
  assert.equal(out.length, 0);
});
