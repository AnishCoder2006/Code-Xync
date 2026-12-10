# Execution worker. Build context = REPO ROOT:
#   docker build -f services/worker/Dockerfile -t codesync-worker .
# It starts sandbox containers through the HOST Docker daemon, so at runtime it needs
# /var/run/docker.sock and SANDBOX_TMP_DIR bind-mounted at the same path on host and
# container (see infra/docker/docker-compose.prod.yml). Socket access = root on the
# host: run it on a separate VM in real production (design doc 3.3).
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
# @prisma/client and the pg adapter come from the root/api workspaces (hoisted).
RUN npm ci -w @codesync/worker -w @codesync/api --include-workspace-root --no-audit --no-fund
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN DATABASE_URL=postgresql://build@localhost/build DIRECT_URL=postgresql://build@localhost/build \
    npx prisma generate --schema prisma/schema.prisma
COPY services/worker ./services/worker
RUN npm run build -w @codesync/worker

FROM node:20-slim
WORKDIR /repo
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Docker CLI only (the daemon is the host's, reached through the mounted socket).
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
ENV NODE_ENV=production
COPY --from=build /repo/package.json ./
COPY --from=build /repo/node_modules ./node_modules
# Whole workspace dirs: npm nests packages there when versions conflict with the root.
COPY --from=build /repo/services/api ./services/api
COPY --from=build /repo/services/worker ./services/worker
WORKDIR /repo/services/worker
# --require loads OpenTelemetry before the app (a no-op without OTEL_EXPORTER_OTLP_ENDPOINT).
CMD ["node", "--require", "./dist/lib/telemetry.js", "dist/index.js"]
