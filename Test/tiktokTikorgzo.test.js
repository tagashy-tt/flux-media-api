'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isAllowedDownload, cookiePairs, PAGE_URL } = require('../src/tiktokTikorgzo');

test('Tikorgzo uses the documented Original Downloader page', () => {
  assert.equal(PAGE_URL, 'https://www.tikwm.com/originalDownloader.html');
});

test('Tikorgzo accepts only HTTPS tokcdn links matching the requested video ID', () => {
  assert.equal(isAllowedDownload('https://v16.tokcdn.com/path/1234567890123456789_original.mp4', '1234567890123456789'), true);
  assert.equal(isAllowedDownload('https://evil.example/1234567890123456789_original.mp4', '1234567890123456789'), false);
  assert.equal(isAllowedDownload('https://v16.tokcdn.com/path/9999999999999999999.mp4', '1234567890123456789'), false);
  assert.equal(isAllowedDownload('http://v16.tokcdn.com/path/1234567890123456789.mp4', '1234567890123456789'), false);
});

test('Tikorgzo converts cookie header into scoped browser cookies', () => {
  const cookies = cookiePairs('_ga=abc; _gcl_au=xyz');
  assert.equal(cookies.length, 2);
  assert.equal(cookies[0].name, '_ga');
  assert.equal(cookies[0].domain, '.tikwm.com');
});
