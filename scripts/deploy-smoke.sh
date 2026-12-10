#!/usr/bin/env bash
# Deploy smoke test (plan Part 3.2). From a clean state: build + start the production
# compose stack under its own project name and port, check every service through Nginx
# and inside the network, run one sandbox job of each kind, then tear everything down.
#
#   bash scripts/deploy-smoke.sh            # exit 0 = all checks passed
#   KEEP=1 bash scripts/deploy-smoke.sh     # leave the stack running afterwards
#   CODESYNC_REGISTRY=ghcr.io/<owner>/ CODESYNC_TAG=sha-abc1234 PULL=1 bash scripts/deploy-smoke.sh
#                                           # test released images (pull, no build): release.yml
#
# Uses its own throwaway settings (random internal secret, bundled Postgres, placeholder
# Clerk keys, mock LLM); never the repo-root .env. Real sign-in is not covered: that
# needs real Clerk keys and is the owner's manual check. Writes a log to
# benchmarks/results/logs/.
set -uo pipefail
cd "$(dirname "$0")/.."

PORT="${SMOKE_HTTP_PORT:-8088}"
PROJECT="codesync-smoke"
COMPOSE_FILE="infra/docker/docker-compose.prod.yml"
LOG_DIR="benchmarks/results/logs"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/deploy-smoke-$(date +%Y%m%d-%H%M%S).log"
# Inside infra/docker so compose resolves it relative to the compose file; gitignored.
ENV_FILE="infra/docker/.smoke.env"
BASE="http://localhost:$PORT"
PLACEHOLDER_PK="pk_test_ZTJlLXBsYWNlaG9sZGVyLmNsZXJrLmFjY291bnRzLmRldiQ="

# Used both for compose interpolation and as every service's runtime env file
# (APP_ENV_FILE), so the smoke stack never reads the repo-root .env or real keys.
cat > "$ENV_FILE" <<EOF
APP_ENV_FILE=./.smoke.env
HTTP_PORT=$PORT
INTERNAL_API_SECRET=smoke-$(date +%s)-$RANDOM$RANDOM
POSTGRES_PASSWORD=smoke
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=$PLACEHOLDER_PK
CLERK_SECRET_KEY=sk_test_smoke_placeholder
LLM_PROVIDER=mock
EOF

dc() { docker compose -p "$PROJECT" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }
log() { echo "$@" | tee -a "$LOG"; }

FAILS=0
check() { # check <name> <ok:0|1> <detail>
  if [ "$2" = "0" ]; then log "PASS $1 $3"; else log "FAIL $1 $3"; FAILS=$((FAILS + 1)); fi
}
http_status() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }
ws_status() { # status line of a WebSocket upgrade with no token (sync answers 401)
  curl -s -i --http1.1 --max-time 5 \
    -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" \
    -H "Sec-WebSocket-Key: c21va2UtdGVzdC1rZXktMDA=" "$1" 2>/dev/null | head -1 | awk '{print $2}'
}

teardown() {
  if [ "${KEEP:-0}" = "1" ]; then
    log "KEEP=1: stack left running (docker compose -p $PROJECT -f $COMPOSE_FILE down -v to remove)"
  else
    log "--- teardown"
    dc down -v --remove-orphans >> "$LOG" 2>&1
  fi
  rm -f "$ENV_FILE"
}
trap teardown EXIT

log "=== deploy smoke $(date -u +%FT%TZ)  commit $(git rev-parse --short HEAD 2>/dev/null)  port $PORT"
log "--- clean state"
dc down -v --remove-orphans >> "$LOG" 2>&1

log "--- sandbox images"
T0=$(date +%s)
dc --profile sandbox-images build >> "$LOG" 2>&1
check "sandbox-images-build" $? "$(( $(date +%s) - T0 ))s"

T0=$(date +%s)
if [ "${PULL:-0}" = "1" ]; then
  log "--- pull ${CODESYNC_REGISTRY:-}codesync-*:${CODESYNC_TAG:-latest} + up (no build; wait for healthy)"
  dc pull --quiet web api worker sync1 ai >> "$LOG" 2>&1
  check "images-pulled" $? "${CODESYNC_REGISTRY:-}*:${CODESYNC_TAG:-latest}"
  dc up -d --no-build --wait --wait-timeout 420 >> "$LOG" 2>&1
else
  log "--- build + up (wait for healthy)"
  dc up -d --build --wait --wait-timeout 420 >> "$LOG" 2>&1
fi
UP=$?
check "compose-up-healthy" $UP "$(( $(date +%s) - T0 ))s"
dc ps -a --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' | tee -a "$LOG"
if [ $UP -ne 0 ]; then
  log "--- logs of unhealthy/exited services"
  dc logs --tail 60 >> "$LOG" 2>&1
fi
MIG=$(dc ps -a --format '{{.Service}} {{.ExitCode}}' | awk '$1=="migrate"{print $2}')
check "migrate-exit-0" "$([ "$MIG" = "0" ] && echo 0 || echo 1)" "exit=$MIG"

log "--- through Nginx ($BASE)"
s=$(http_status "$BASE/nginx-health");  check "nginx-health" "$([ "$s" = 200 ] && echo 0 || echo 1)" "$s"
body=$(curl -s --max-time 10 "$BASE/api/health")
check "api-health-via-nginx" "$(echo "$body" | grep -q '"ok":true' && echo 0 || echo 1)" "$body"
s=$(http_status "$BASE/monaco/vs/loader.js"); check "web static asset" "$([ "$s" = 200 ] && echo 0 || echo 1)" "$s"
# Placeholder Clerk keys: a page may answer 200 or a Clerk handshake redirect (3xx); a
# 5xx means the app itself is broken.
for p in / /benchmarks /sign-in; do
  s=$(http_status "$BASE$p"); check "web $p (no 5xx)" "$([ "$s" -ge 200 ] && [ "$s" -lt 400 ] && echo 0 || echo 1)" "$s"
done
s=$(ws_status "$BASE/sync/smoke-room");                check "ws-upgrade /sync/<room> reaches sync (401 no token)" "$([ "$s" = 401 ] && echo 0 || echo 1)" "$s"
s=$(ws_status "$BASE/sync?roomId=x&mode=terminal");    check "ws-upgrade /sync?... (terminal) reaches sync (401)" "$([ "$s" = 401 ] && echo 0 || echo 1)" "$s"
s=$(http_status "$BASE/sync/health");                  check "sync plain HTTP blocked" "$([ "$s" = 404 ] && echo 0 || echo 1)" "$s"
s=$(http_status -X POST "$BASE/api/execution/sandbox"); check "internal sandbox endpoint blocked" "$([ "$s" = 404 ] && echo 0 || echo 1)" "$s"
s=$(http_status "$BASE/api/rooms");                    check "api auth enforced (401)" "$([ "$s" = 401 ] && echo 0 || echo 1)" "$s"

log "--- inside the network"
dc exec -T api node - < scripts/deploy-smoke-internal.js 2>&1 | tee -a "$LOG.internal"
INTERNAL=${PIPESTATUS[0]}
cat "$LOG.internal" >> "$LOG"; rm -f "$LOG.internal"
[ "$INTERNAL" = "0" ] || FAILS=$((FAILS + 1))

log "--- interactive runs (typed input relayed to the program)"
dc exec -T api node - < scripts/interactive-smoke-internal.js 2>&1 | tee -a "$LOG.internal"
INTERACTIVE=${PIPESTATUS[0]}
cat "$LOG.internal" >> "$LOG"; rm -f "$LOG.internal"
[ "$INTERACTIVE" = "0" ] || FAILS=$((FAILS + 1))

log "--- result: $FAILS failed check(s); log: $LOG"
[ "$FAILS" = "0" ]
