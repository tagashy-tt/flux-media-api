# Flux Media API — TikTok Toby + Instagram Polaris fix

Prepared against `tagashy-tt/flux-media-api` main, package version 1.4.4.

## Apply safely

1. Extract this ZIP.
2. Open a terminal at the root of `flux-media-api` (the folder containing `package.json`).
3. Run:

```bash
node /path/to/flux-fix/apply.js
npm install
node --check src/tiktokToby.js
node --check src/igFast.js
node --check src/server.js
node --test
```

`apply.js` checks that each expected code section exists before editing it and creates `.bak-flux-fix` backups beside modified files. It copies the Toby adapter and two tests into the repository. If a section does not match this repository version, it stops instead of guessing.

## What changes

- TikTok: tries Toby v3 and v1, then compares those URLs with the existing official TikTok page candidates. Every downloaded candidate is inspected with ffprobe; selection uses actual resolution, FPS, bitrate and file size. No re-encoding is introduced.
- Instagram: adds a public-page extractor that reads `xig_polaris_media.if_not_gated_logged_out` before trying the old anonymous GraphQL request. Private/age-gated posts still need a valid session. yt-dlp and gallery-dl remain as fallbacks.
- Docker: installs Playwright Chromium for Toby's browser-backed paths; the existing system Chromium remains available to `browserSniff.js`.

This is a source patch, not a verified production release. The adapter tests can run locally, but a live smoke test is still required with a public TikTok URL and an Instagram reel/post. Check the resulting file's metadata and size; 4K labeling alone does not prove byte-identical original media.

GitHub write operations were denied by the connected integration (HTTP 403), so no commit, PR, or Railway deployment was made. Production remains unchanged.
