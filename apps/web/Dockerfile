# Web app (Next.js, production build). Build context = REPO ROOT:
#   docker build -f apps/web/Dockerfile --build-arg NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_... -t codesync-web .
# NEXT_PUBLIC_* values are inlined at build time. The defaults (/api, /sync) are
# same-origin paths behind Nginx, so the image does not depend on the domain.
FROM node:20-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY services/api/package.json services/api/
COPY services/sync/package.json services/sync/
COPY services/worker/package.json services/worker/
COPY tests/playwright/package.json tests/playwright/
RUN npm ci -w @codesync/web --no-audit --no-fund
COPY apps/web ./apps/web
# /benchmarks and the landing page read these at build time (getStaticProps).
COPY benchmarks/results ./benchmarks/results
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_API_URL=/api
ARG NEXT_PUBLIC_SYNC_URL=/sync
ENV NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY \
    NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    NEXT_PUBLIC_SYNC_URL=$NEXT_PUBLIC_SYNC_URL \
    NEXT_TELEMETRY_DISABLED=1
RUN test -n "$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY" || (echo "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY build arg is required" && exit 1)
RUN npm run build -w @codesync/web

FROM node:20-slim
WORKDIR /repo
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build /repo/package.json ./
COPY --from=build /repo/node_modules ./node_modules
# Whole workspace dir (.next, public, and packages npm nested here on version conflicts).
COPY --from=build /repo/apps/web ./apps/web
USER node
WORKDIR /repo/apps/web
EXPOSE 3000
CMD ["node", "../../node_modules/next/dist/bin/next", "start", "-p", "3000"]
