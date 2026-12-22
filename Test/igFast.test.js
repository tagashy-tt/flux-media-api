'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { polarisNodeFromHtml, parseJsonValueAfter } = require('../src/igFast');

test('reads public Polaris media from embedded page JSON', () => {
  const html = '<script>window.__data={"xig_polaris_media":{"if_not_gated_logged_out":{"is_video":true,"video_url":"https://cdninstagram.com/v.mp4"}}};</script>';
  const node = polarisNodeFromHtml(html);
  assert.equal(node.is_video, true);
  assert.equal(node.video_url, 'https://cdninstagram.com/v.mp4');
});

test('parses braces inside quoted strings safely', () => {
  const value = parseJsonValueAfter('prefix "xig_polaris_media": {"caption":"a } b", "ok":true}', '"xig_polaris_media"');
  assert.equal(value.caption, 'a } b');
});
