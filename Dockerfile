FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 python3-pip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp[default] installs the matching yt-dlp-ejs package for YouTube JS challenges.
# curl-cffi lets yt-dlp read public Instagram posts without a login.
RUN python3 -m pip install --break-system-packages --no-cache-dir -U "yt-dlp[default,curl-cffi]" gallery-dl

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src ./src

ENV NODE_ENV=production
CMD ["npm","start"]
