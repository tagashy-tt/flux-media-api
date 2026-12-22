'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/instagramCore');

test('accepts Instagram post/reel links and rejects foreign hosts', () => {
  assert.equal(core.shortcodeOf('https://www.instagram.com/reel/ABC_123/'), 'ABC_123');
  assert.equal(core.shortcodeOf('https://instagr.am/p/ABC123/'), 'ABC123');
  assert.equal(core.shortcodeOf('https://evilinstagram.com/p/ABC123/'), null);
  assert.equal(core.shortcodeOf('not a url'), null);
});

test('converts shortcode to numeric media id deterministically', () => {
  assert.equal(core.mediaId('B'), '1');
  assert.equal(core.mediaId('BA'), '64');
  assert.throws(() => core.mediaId('bad!'), /shortcode inválido/);
});

test('parses DASH video and audio and selects highest pixel area', () => {
  const xml = `<MPD><AdaptationSet mimeType="video/mp4"><Representation id="1" width="720" height="1280" bandwidth="1000" codecs="avc1"><BaseURL>https://cdn.test/720.mp4</BaseURL></Representation><Representation id="2" width="1080" height="1920" bandwidth="2000" codecs="avc1"><BaseURL>https://cdn.test/1080.mp4?x=1&amp;y=2</BaseURL></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation bandwidth="300"><BaseURL>https://cdn.test/audio.m4a</BaseURL></Representation></AdaptationSet></MPD>`;
  assert.deepEqual(core.parseDash(xml), { video: 'https://cdn.test/1080.mp4?x=1&y=2', audio: 'https://cdn.test/audio.m4a', width: 1080, height: 1920 });
  assert.equal(core.parseDash('<MPD/>'), null);
});

test('normalizes a reel node and keeps the best exposed video metadata', () => {
  const node = { is_video: true, video_url: 'https://cdn.test/fallback.mp4',
    video_versions: [ { url: 'https://cdn.test/720.mp4', width: 720, height: 1280 }, { url: 'https://cdn.test/1080.mp4', width: 1080, height: 1920 } ],
    dimensions: { width: 720, height: 1280 }, video_duration: 12.5,
    owner: { username: 'flux' }, edge_media_to_caption: { edges: [{ node: { text: 'Hello' } }] } };
  const items = core.itemsFrom(node);
  assert.equal(items.length, 1); assert.equal(items[0].url, 'https://cdn.test/1080.mp4');
  assert.equal(items[0].width, 1080); assert.equal(items[0].duration, 12.5);
  assert.deepEqual(core.metaOf(node), { title: 'Hello', uploader: 'flux', description: 'Hello' });
});

test('extracts every carousel item, including photos and videos', () => {
  const node = { carousel_media: [
    { image_versions2: { candidates: [{ url: 'https://cdn.test/small.jpg', width: 100, height: 100 }, { url: 'https://cdn.test/large.jpg', width: 1000, height: 1000 }] } },
    { is_video: true, video_url: 'https://cdn.test/clip.mp4', original_width: 1080, original_height: 1920 }
  ] };
  const items = core.itemsFrom(node);
  assert.deepEqual(items.map(x => x.kind), ['photo', 'video']);
  assert.equal(items[0].url, 'https://cdn.test/large.jpg');
});

test('rejects non-http media URLs and malformed DASH URLs', () => {
  assert.deepEqual(core.itemsFrom({ is_video: true, video_url: 'file:///etc/passwd', display_url: 'javascript:alert(1)' }), []);
  assert.equal(core.parseDash('<MPD><AdaptationSet><Representation><BaseURL>file:///tmp/a.mp4</BaseURL></Representation></AdaptationSet></MPD>'), null);
});
