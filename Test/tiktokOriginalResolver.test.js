'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const resolver = require('../src/tiktokOriginalResolver');
const id = '7721399422537583893';
const url = `https://v16.tokcdn.com/aabbcc/112233/${id}_original.mp4`;

test('extracts matching direct original tokcdn URL from response', () => assert.equal(resolver.extractOriginalUrl(`<a href="${url}">download</a>`, id), url));
test('supports escaped JSON URLs', () => assert.equal(resolver.extractOriginalUrl(JSON.stringify({ play: url }).replaceAll('/', '\\/'), id), url));
test('rejects a different video ID', () => assert.equal(resolver.extractOriginalUrl(url, '7721399422537583894'), null));
test('rejects non-tokcdn hosts and malformed IDs', () => {
  assert.equal(resolver.extractOriginalUrl(url.replace('v16.tokcdn.com', 'evil.example'), id), null);
  assert.equal(resolver.extractOriginalUrl(url, 'abc'), null);
});
test('creates a candidate with unknown metadata until ffprobe validates it', () => assert.deepEqual(resolver.toVariant(url), { width: null, height: null, fps: null, bitrate: null, codec: null, source: 'tiktok-original-cdn', urls: [url] }));
