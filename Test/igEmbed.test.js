'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ig = require('../src/igFast');
const ctx = { gql_data: { shortcode_media: { is_video: true, video_url: 'https://scontent.cdninstagram.com/v/a.mp4', display_url: 'https://scontent.cdninstagram.com/a.jpg', dimensions: { width: 720, height: 1280 }, owner: { username: 'u' } } } };
const html = '<script>{"contextJSON":' + JSON.stringify(JSON.stringify(ctx)) + ',"x":1}</script>';
test('nodeFromEmbed + itemsFrom', () => {
  const n = ig.nodeFromEmbed(html);
  const items = ig.itemsFrom(n);
  assert.strictEqual(items[0].kind, 'video'); assert.match(items[0].url, /a\.mp4$/);
});
test('nodeFromEmbed sin datos → null', () => assert.strictEqual(ig.nodeFromEmbed('<html></html>'), null));
