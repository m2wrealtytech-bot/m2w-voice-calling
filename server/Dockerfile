FROM node:20-alpine

WORKDIR /app

COPY server/package.json server/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev --no-audit --no-fund; fi

COPY server/src ./src
RUN mkdir -p /app/data/recordings /app/data/backups && chown -R node:node /app

USER node

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD sh -c 'wget -qO- "http://127.0.0.1:${PORT:-4000}/health" || exit 1'

CMD ["node", "src/index.js"]
