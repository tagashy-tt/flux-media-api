# Flux Media API — TikTok HD provider patch

This patch adds the same core strategy used by the `hungr1yuri/yoink` TikTok engine: call `@tobyg74/tiktok-api-dl` v3 for its `videoHD` URL, then fall back to v1 metadata URLs. Yoink itself is not a separate independent extractor; its `tobyApi.js` wraps this same package and calls v3 then v1.

## Important quality caveat

`videoHD` is a provider-served HD candidate. It is **not proof** that the file is byte-for-byte identical to the creator's upload. The only way to prove that is to compare SHA-256 with a known copy of the creator's original file. The patch downloads candidates without re-encoding, probes their actual streams, and compares resolution, FPS, bitrate, then file size.

## Files

- `src/tiktokToby.js` — Toby v3/v1 resolver and response normalization.
- `server-function.patch` — targeted change to `src/server.js` to add Toby candidates to the existing candidate comparison.
- `package-json.patch` — adds the exact `@tobyg74/tiktok-api-dl` 1.4.0 dependency.
- `test/tiktokToby.test.js` — offline normalization/priority tests.

## Apply

From the repository root, run:

```sh
patch -p1 < /path/to/server-function.patch
patch -p1 < /path/to/package-json.patch
mkdir -p src test
cp /path/to/src/tiktokToby.js src/tiktokToby.js
cp /path/to/test/tiktokToby.test.js test/tiktokToby.test.js
npm install
node --test test/tiktokToby.test.js
node --check src/tiktokToby.js
node --check src/server.js
```

Do not deploy until the live TikTok comparison is run and reviewed. No API key, cookies, or private credentials are included in this patch.
