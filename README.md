# Flux Media API v1.0

Private extraction API intended to be shared by Flux Bot and TAY WhatsApp Bot.

## Deploy to Railway

1. Create a **private** GitHub repository, e.g. `flux-media-api`.
2. Upload the contents of this ZIP to the repository root (not the ZIP itself).
3. In Railway, create a new project/service from that repository.
4. Railway detects `Dockerfile`; deploy.
5. Add variables in Railway:
   - `FLUX_API_KEY`: long random secret used only by Flux Bot.
   - `WHATSAPP_API_KEY`: a different long random secret used only by WhatsApp.
   - Optional `BINOX_API_KEY`: separate secret for Binox's own server. On that server it goes in `WHATSAPP_API_KEY`, together with `FLUX_MEDIA_API_URL`. Delete the variable here to revoke access.
   - Optional `YT_COOKIES_B64` and `IG_COOKIES_B64`: base64-encoded Netscape cookie files, only if you are authorized to use those sessions. Do not commit cookie files.
   - Optional `MAX_DOWNLOAD_MB=180`, `DOWNLOAD_TIMEOUT_SEC=240`, `MAX_CONCURRENT_DOWNLOADS=2`.
6. Generate a Railway public domain.
7. Test `https://YOUR-DOMAIN/api/v1/health` (health is intentionally public and contains no secrets).

Generate keys locally with:
`openssl rand -hex 32`

To encode a Netscape cookie file locally:
`base64 -w 0 cookies.txt`
Do not paste cookie contents into chat, GitHub, or source files. Store only the resulting value in Railway Variables. Rotate/revoke any session cookies that were previously exposed in archives or screenshots.

## Endpoints

All endpoints except health require `x-api-key`.

- `GET /api/v1/health`
- `GET /api/v1/capabilities`
- `GET /api/v1/extract?url=<encoded-url>`
- `GET /api/youtube/download?url=<encoded-url>&type=video&quality=1080`
- `GET /api/v1/download?url=<encoded-url>&type=video&quality=1080`
- `POST /api/v1/download` JSON `{ "url": "...", "type": "video", "quality": "1080" }`

`maxmb=<size>` (optional, videos) picks a source that already fits that size. `quality` above 1080 (up to 1440) is only used when it fits.

Downloads are streamed as binary. `type=audio` returns MP3; `type=video` requests MP4 where the source permits. The `/api/youtube/download` route is kept compatible with the current TAY WhatsApp `anydl.js` integration (`x-api-key`, `url`, `type`, `quality`).

## Connect TAY WhatsApp Bot

Set:
- `YT_API_URL=https://YOUR-DOMAIN`
- `YT_API_KEY=<WHATSAPP_API_KEY>`

Current WhatsApp code uses this endpoint for YouTube only. To enable Instagram and other supported platforms through this API, its `anydl.js` integration must be extended to call `/api/v1/download` for those URLs too. That change is deliberately not made in this API ZIP.

## Connect Flux Bot

Set:
- `FLUX_MEDIA_API_URL=https://YOUR-DOMAIN`
- `FLUX_MEDIA_API_KEY=<FLUX_API_KEY>`

The supplied Flux v4.3 ZIP does not yet contain a client for this API. Add a small client in its download path, preserving existing local yt-dlp/Cobalt/Instagram fallbacks. Do not replace existing routes until the API has been tested.

## Notes and limitations

- Instagram: public posts are read **without a login** first (yt-dlp with curl-cffi, then gallery-dl). The `IG_COOKIES_B64` session is only used when those fail, so it lasts longer. `IG_PROBE_URL` (optional, comma separated public links) logs at boot which methods work.

- This service does not guarantee that every URL will work. Platform changes, access controls, rate limits, age/region restrictions, invalid cookies, and datacenter IP reputation can prevent extraction.
- Use it only for content you own or are authorized to download, and in accordance with platform terms and applicable law.
- Cookie authentication is optional and must use valid sessions. Cookies are never bundled in this repository.
- Temporary files live in `/tmp`; Railway ephemeral storage is not persistent. This API streams and removes each file after response.
- The API uses a bounded number of concurrent downloads and a maximum file size.
- `MAX_DOWNLOAD_MB` is a file-size safety ceiling, not a data-plan quota.
- Do not expose API keys in public client apps. Keep them only in server-side bot environments.
