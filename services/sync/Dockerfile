# Sync service image. Self-contained: builds its own Prisma client from
# services/sync/prisma/schema.prisma (a checked copy of the root schema) and imports
# nothing from services/api. Build context = services/sync.
FROM node:20-slim
WORKDIR /app
COPY package.json ./
COPY prisma ./prisma/
RUN npm install --no-audit --no-fund
RUN npx prisma generate --schema prisma/schema.prisma
COPY . .
RUN npm run build
EXPOSE 4001
# --require loads OpenTelemetry before the app (a no-op without OTEL_EXPORTER_OTLP_ENDPOINT).
CMD ["node", "--require", "./dist/lib/telemetry.js", "dist/index.js"]
