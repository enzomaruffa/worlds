# webrato variant: Alpine base with Chromium from Alpine packages, for post-deploy screenshots.
FROM oven/bun:1-alpine
RUN apk add --no-cache tar chromium
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY sdk ./sdk
COPY server ./server
COPY cli ./cli
COPY docs ./docs
COPY spec ./spec
COPY scripts ./scripts
RUN bun run build:sdk && bun run build:docs
COPY homepage ./homepage
COPY tutorial ./tutorial
COPY docsite ./docsite
COPY universe ./universe
ENV NODE_ENV=production WORLDS_PORT=8420 WORLDS_DATA_DIR=/data WORLDS_CHROME=/usr/bin/chromium
RUN mkdir -p /data
EXPOSE 8420
CMD ["bun", "server/index.ts"]
