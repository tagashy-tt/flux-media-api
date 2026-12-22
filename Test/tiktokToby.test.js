'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeV3, normalizeV1, mergeCandidates } = require('../src/tiktokToby');

test('Toby v3 prefers its HD URL and retains SD as a fallback', () => {
  const result = normalizeV3({ status: 'success', result: {
    type: 'video', videoHD: 'https://cdn.example/hd.mp4', videoSD: 'https://cdn.example/sd.mp4'
  } });
  assert.deepEqual(result.candidates.map((candidate) => candidate.source), ['toby-v3-hd', 'toby-v3-sd']);
});

test('Toby v1 normalizes playAddr and downloadAddr arrays', () => {
  const result = normalizeV1({ status: 'success', result: {
    type: 'video', video: { playAddr: ['https://cdn.example/play.mp4'], downloadAddr: ['https://cdn.example/download.mp4'] }
  } });
  assert.deepEqual(result.candidates.map((candidate) => candidate.url), [
    'https://cdn.example/play.mp4', 'https://cdn.example/download.mp4'
  ]);
});

test('candidate merge removes duplicate URLs without changing source priority', () => {
  const merged = mergeCandidates(
    { candidates: [{ url: 'https://cdn.example/a.mp4', source: 'hd' }] },
    { candidates: [{ url: 'https://cdn.example/a.mp4', source: 'duplicate' }, { url: 'https://cdn.example/b.mp4', source: 'sd' }] }
  );
  assert.deepEqual(merged.map((candidate) => candidate.source), ['hd', 'sd']);
});

test('Toby v3 recognizes photo posts without treating image URLs as videos', () => {
  const result = normalizeV3({ status: 'success', result: {
    type: 'image', images: ['https://cdn.example/slide.webp']
  } });
  assert.deepEqual(result.images, ['https://cdn.example/slide.webp']);
  assert.deepEqual(result.candidates, []);
});
