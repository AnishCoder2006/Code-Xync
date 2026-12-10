#!/usr/bin/env bash
# Chaos drill (plan Day 3a). Starts the production compose stack plus Grafana LGTM under
# its own project name and ports, runs scripts/chaos/drill.ts against it (kill a sync
# node, restart Redis, kill the worker mid-job, all under live editing), writes
# benchmarks/results/chaos-report.md, then tears the stack down.
#
#   bash scripts/chaos.sh            # exit 0 = no edit lost, replicas converged, jobs recovered
#   KEEP=1 bash scripts/chaos.sh     # leave the stack running (Grafana on :3002)
#
# Same throwaway settings as scripts/deploy-smoke.sh (never the repo-root .env). Needs
# ~3 GB free in Docker; stop other stacks first on an 8 GB machine.
set -uo pipefail
cd "$(dirname "$0")/.."

PROJECT="codesync-chaos"
HTTP_PORT="${CHAOS_HTTP_PORT:-8089}"
GRAFANA_PORT="${CHAOS_GRAFANA_PORT:-3002}"
ENV_FILE="infra/docker/.chaos.env"
LOG_DIR="benchmarks/results/logs"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/chaos-$(date +%Y%m%d-%H%M%S).log"

cat > "$ENV_FILE" <<ENV
APP_ENV_FILE=./.chaos.env
HTTP_PORT=$HTTP_PORT
GRAFANA_PORT=$GRAFANA_PORT
INTERNAL_API_SECRET=chaos-$(date +%s)-$RANDOM$RANDOM
POSTGRES_PASSWORD=chaos
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_ZTJlLXBsYWNlaG9sZGVyLmNsZXJrLmFjY291bnRzLmRldiQ=
CLERK_SECRET_KEY=sk_test_chaos_placeholder
LLM_PROVIDER=mock
ENV

FILES=(-f infra/docker/docker-compose.prod.yml -f infra/docker/docker-compose.observability.yml -f infra/docker/docker-compose.chaos.yml)
dc() { docker compose -p "$PROJECT" "${FILES[@]}" --env-file "$ENV_FILE" "$@"; }

teardown() {
  if [ "${KEEP:-0}" = "1" ]; then
    echo "KEEP=1: stack left running (Grafana http://localhost:$GRAFANA_PORT)"
  else
    echo "--- teardown"; dc down -v --remove-orphans >> "$LOG" 2>&1
  fi
  rm -f "$ENV_FILE"
}
trap teardown EXIT

echo "=== chaos drill $(date -u +%FT%TZ)  log: $LOG"
dc down -v --remove-orphans >> "$LOG" 2>&1
echo "--- build sandbox images + stack (cached after the first run)"
dc --profile sandbox-images build >> "$LOG" 2>&1 || { echo "sandbox image build failed (see $LOG)"; exit 1; }
dc up -d --build --wait --wait-timeout 600 >> "$LOG" 2>&1 || { echo "stack did not become healthy (see $LOG)"; dc ps -a; exit 1; }
dc ps --format 'table {{.Service}}\t{{.Status}}'

# Args for `docker compose` in the drill (paths absolute so it can run from anywhere).
ARGS=$(node -e 'const [p,e,...f]=process.argv.slice(1);console.log(JSON.stringify(["-p",p,...f.flatMap(x=>["-f",require("path").resolve(x)]),"--env-file",require("path").resolve(e)]))' \
  "$PROJECT" "$ENV_FILE" infra/docker/docker-compose.prod.yml infra/docker/docker-compose.observability.yml infra/docker/docker-compose.chaos.yml)
CHAOS_DC_ARGS="$ARGS" CHAOS_HTTP_PORT="$HTTP_PORT" CHAOS_GRAFANA_PORT="$GRAFANA_PORT" \
  npx tsx scripts/chaos/drill.ts 2>&1 | tee -a "$LOG"
exit "${PIPESTATUS[0]}"
