# Flux Media API

**An open-source media integration API by TGS Studio.**

Flux Media API is a self-hostable Node.js service that provides a unified interface for media extraction, downloads, search, and content identification.

It is designed for server-side integrations, including projects such as **Flux Bot** and **TAY WhatsApp Bot**.

The source code is licensed under the **Apache License 2.0**.

> **Important:** This project is intended for legitimate and authorized use. Only process content you own or have permission to access. Users and operators are responsible for complying with applicable laws and third-party platform terms.

---

## Table of Contents

- [Features](#features)
- [API Overview](#api-overview)
- [Authentication](#authentication)
- [Configuration](#configuration)
- [Deployment with Railway](#deployment-with-railway)
- [Integrations](#integrations)
- [Search and Identification](#search-and-identification)
- [Media Quality and Processing](#media-quality-and-processing)
- [Security](#security)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [License](#license)

---

## Features

- Unified API for supported media extraction and download workflows.
- Video and audio download responses.
- Dedicated API capability discovery endpoint.
- Search across supported anime, manga, manhwa, manhua, series, and movie categories.
- Image, sticker, GIF, and video identification workflows.
- API-key authentication for protected endpoints.
- Configurable file-size, timeout, and concurrency limits.
- Optional integrations with external search and identification providers.
- Self-hosting support, including Railway deployments.
- Designed for integration with Discord bots, WhatsApp bots, and other backend services.

**Note:** Feature availability depends on the deployed version, provider configuration, source platform availability, and network conditions. Not every URL or provider is guaranteed to work.

---

## API Overview

Set your deployment URL as the API base URL:

```text
https://YOUR-DOMAIN
```

### Available Endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/v1/health` | Public health check |
| GET | `/api/v1/capabilities` | Lists available API capabilities |
| GET | `/api/v1/extract?url=<encoded-url>` | Extracts media information |
| GET | `/api/v1/download?url=<encoded-url>&type=video` | Downloads supported media |
| POST | `/api/v1/download` | Downloads media using a JSON request |
| GET | `/api/youtube/download?url=<encoded-url>&type=video&quality=1080` | Backward-compatible YouTube download route |
| GET | `/api/v1/search?q=<name>&type=<category>` | Searches supported catalog categories |
| POST | `/api/v1/identify` | Identifies submitted visual media |

Check `/api/v1/capabilities` on your deployment to discover the functionality available in that version.

### Download Request

Example JSON body:

```json
{
  "url": "https://example.com/media",
  "type": "video"
}
```

Supported media types:

- `video`
- `audio`

Audio responses use MP3. Video processing attempts to preserve the best available source quality and compatible container where possible.

Optional parameters may include:

- `quality`: Requested video quality.
- `maxmb`: Maximum target size in MB, where supported.

Actual output depends on the source and available formats.

---

## Authentication

Protected endpoints use API-key authentication.

Include your key in the request header:

```http
x-api-key: YOUR_API_KEY
```

The health endpoint is publicly accessible.

### Security Recommendations

- Use separate API keys for different clients.
- Never expose server API keys in frontend or mobile application code.
- Rotate keys if they are accidentally exposed.
- Store credentials in environment variables or a secrets manager.

---

## Configuration

Configure your environment variables through your hosting provider.

### Core Variables

| Variable | Description |
|---|---|
| `FLUX_API_KEY` | Main Flux API authentication key |
| `WHATSAPP_API_KEY` | Authentication key for the WhatsApp integration |
| `BINOX_API_KEY` | Optional separate client key, if that integration is enabled |

### Optional Provider Variables

| Variable | Description |
|---|---|
| `YT_COOKIES_B64` | Authorized YouTube session cookies |
| `IG_COOKIES_B64` | Authorized Instagram session cookies |
| `SAUCENAO_KEY` | SauceNAO provider key |
| `SERPAPI_KEY` | SerpAPI provider key |
| `TMDB_KEY` | TMDB provider key |
| `TRACEMOE_KEY` | Trace.moe provider key |

### Optional Limits

| Variable | Documented Default |
|---|---:|
| `MAX_DOWNLOAD_MB` | `1024` |
| `DOWNLOAD_TIMEOUT_SEC` | `240` |
| `MAX_CONCURRENT_DOWNLOADS` | `2` |
| `MAX_CONCURRENT_SEARCHES` | `3` |
| `MAX_SEARCH_UPLOAD_MB` | `40` |

Other configuration options documented by the implementation include:

```env
ADULT_CLIENTS=flux
LENS_CLIENTS=flux,whatsapp
IG_PROBE_URL=
```

Only configure variables supported by your deployed version.

### Generate an API Key

You can generate a random key with:

```bash
openssl rand -hex 32
```

Never commit API keys, session cookies, passwords, or other credentials to the repository.

---

## Deployment with Railway

Flux Media API can be deployed using [Railway](https://railway.com/).

### Deployment Steps

1. Fork this repository or create your own deployment repository.
2. Create a new Railway project.
3. Deploy the repository from GitHub.
4. Review the detected build configuration and Dockerfile.
5. Add the required environment variables in Railway.
6. Generate a public domain for your service.
7. Test the health endpoint.
8. Configure your bot or application to use the deployed API URL.

### Verify Your Deployment

Open:

```text
https://YOUR-DOMAIN/api/v1/health
```

A successful response indicates that the health endpoint is reachable.

### Storage Notes

Temporary files may be stored in `/tmp` during processing. Railway deployments should not assume temporary files will persist between restarts or deployments.

---

## Integrations

Flux Media API is designed to work as a backend service for multiple applications.

### Flux Bot

Example configuration:

```env
FLUX_MEDIA_API_URL=https://YOUR-DOMAIN
FLUX_MEDIA_API_KEY=YOUR_FLUX_API_KEY
```

Keep these values on the bot's server, not in public client code.

### TAY WhatsApp Bot

Example configuration:

```env
YT_API_URL=https://YOUR-DOMAIN
YT_API_KEY=YOUR_WHATSAPP_API_KEY
```

The existing integration uses the backward-compatible YouTube download route.

Other platform integrations require corresponding client-side implementation.

### Third-Party Integrations

Other applications can connect using the API base URL and a dedicated API key.

For production environments, use separate credentials for each application.

---

## Search and Identification

The API includes search and identification workflows that can use external providers.

### Search Categories

Documented search categories include:

- Anime
- Manga
- Manhwa
- Manhua
- Series
- Movies

Search behavior and available results depend on the configured providers.

### Identification

The identification workflow accepts visual media such as:

- Images
- Stickers
- GIFs
- Videos

The documented request options include:

- `type`: `anime` or `manga`
- `origin`: Optional origin/category information.
- `only`: Optional comma-separated provider selection.

Possible provider selections include:

```text
SauceNAO,IQDB
```

Responses may include fields such as `match`, `guess`, `possible`, `engines`, `lensUsed`, and `errors`, depending on the workflow and providers available.

### Provider Availability

External integrations may require their own API keys and are subject to provider availability, rate limits, and service restrictions.

---

## Media Quality and Processing

Media extraction and processing are best-effort operations.

- The API attempts to select the best available source streams.
- Audio and video streams may require container remuxing.
- Stream copying is preferred where compatible, avoiding unnecessary re-encoding.
- Explicit size limits may require selecting a lower-quality source.
- The API cannot recover original camera quality if the source platform does not provide it.

### TikTok Quality Selection

The documented TikTok workflow evaluates available bitrate metadata and uses `ffprobe` to verify eligible variants.

The implementation documents selection limits of up to:

- 2160p at 60 FPS.
- 1080p at 120 FPS.

These are selection limits, not guarantees. Actual output depends on the formats made available by the source platform.

---

## Security

When operating a public deployment:

- Store all credentials in environment variables.
- Use dedicated API keys for individual clients.
- Rotate compromised credentials immediately.
- Never commit cookies, tokens, passwords, or `.env` files.
- Restrict access to hosting dashboards and logs.
- Configure reasonable download-size and concurrency limits.
- Use only authorized accounts and sessions.
- Avoid exposing sensitive information through error messages or public endpoints.

Do not use this software to access private content, bypass access controls, evade paywalls, or infringe third-party rights.

---

## Limitations

Flux Media API depends on external platforms and services.

Availability may be affected by:

- Third-party platform changes.
- Rate limits and access restrictions.
- Expired or invalid sessions.
- Regional availability.
- Network conditions and provider outages.
- Changes to external APIs.

Publishing the source code does not make the hosted API, its credentials, or third-party services automatically public or free.

Operators are responsible for their own deployments, credentials, usage, and compliance with applicable policies and laws.

---

## Contributing

Contributions are welcome!

You can contribute through:

- Bug reports.
- Feature requests.
- Documentation improvements.
- Code improvements.
- Pull requests.

### Contribution Guidelines

1. Check existing issues before opening a new one.
2. Explain the problem or proposed improvement clearly.
3. Keep changes focused and documented.
4. Add or update tests when appropriate.
5. Never include private credentials or session cookies in commits.

Contributions are subject to the Apache License 2.0 and any applicable contribution terms.

---

## License

Copyright 2026 TGS Studio.

Flux Media API is licensed under the **Apache License, Version 2.0**.

See the [LICENSE](LICENSE) file for the complete license text.

The license applies to the source code. It does not grant general permission to use TGS Studio trademarks, branding, or product names.

---

**Maintained by TGS Studio.**
