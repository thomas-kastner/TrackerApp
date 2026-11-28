# TrackerApp server image. Build from the repository root:
#   docker build -f server/Dockerfile -t trackerapp .
FROM node:22-alpine

RUN apk add --no-cache tzdata
WORKDIR /app

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY server/src ./src
COPY server/migrations ./migrations
COPY trackerapp.html ./public/trackerapp.html

ENV NODE_ENV=production PORT=3000 FILES_DIR=/data/files TZ=Europe/Berlin
RUN mkdir -p /data/files && chown -R node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null || exit 1
CMD ["node", "src/index.js"]
