# API service. Build context = REPO ROOT (npm workspaces share the root lockfile and
# the root prisma/ schema):
#   docker build -f services/api/Dockerfile -t codesync-api .
# The same image runs the one-shot `prisma migrate deploy` (see docker-compose.prod.yml).
FROM node:20-slim AS build
WORKDIR /repo
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY services/api/package.json services/api/
COPY services/sync/package.json services/sync/
COPY services/worker/package.json services/worker/
COPY tests/playwright/package.json tests/playwright/
RUN npm ci -w @codesync/api --include-workspace-root --no-audit --no-fund
COPY prisma ./prisma
COPY prisma.config.ts ./
# prisma.config.ts reads these; generate never connects, so placeholders are enough.
RUN DATABASE_URL=postgresql://build@localhost/build DIRECT_URL=postgresql://build@localhost/build \
    npx prisma generate --schema prisma/schema.prisma
COPY services/api ./services/api
RUN npm run build -w @codesync/api

FROM node:20-slim
WORKDIR /repo
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /repo/package.json /repo/package-lock.json /repo/prisma.config.ts ./
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/prisma ./prisma
# Whole workspace dir: npm nests packages here when versions conflict with the root.
COPY --from=build /repo/services/api ./services/api
USER node
WORKDIR /repo/services/api
EXPOSE 4000
# --require loads OpenTelemetry before the app (a no-op without OTEL_EXPORTER_OTLP_ENDPOINT).
CMD ["node", "--require", "./dist/lib/telemetry.js", "dist/index.js"]
