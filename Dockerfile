FROM node:26-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 python3-pip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp[default] installs the matching yt-dlp-ejs package for YouTube JS challenges.
# curl-cffi lets yt-dlp read public Instagram posts without a login.
RUN python3 -m pip install --break-system-packages --no-cache-dir -U "yt-dlp[default,curl-cffi]" gallery-dl

# Chromium (headless) para el último recurso de páginas con JavaScript/Cloudflare (src/browserSniff.js). BROWSER_SNIFF=off lo desactiva.
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
ENV CHROMIUM_PATH=/usr/bin/chromium

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src ./src

ENV NODE_ENV=production
CMD ["npm","start"]
