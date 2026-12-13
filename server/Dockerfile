# TrackerApp server image. Build from the repository root:
#   docker build -f server/Dockerfile -t trackerapp .
# Debian, not Alpine: with Docker Desktop's DNS, Alpine's resolver gets only IPv6 addresses for
# Microsoft's servers, and containers have no IPv6 route (OAuth sign-in and token refresh failed).
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*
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
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/index.js"]
