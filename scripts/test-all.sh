#!/usr/bin/env bash
# Builds every service and runs every unit test, from a fresh clone, with one command:
#   npm test        (or: bash scripts/test-all.sh)
#
# Needs: Node.js 20+ with npm, Python 3.12, bash (Git Bash on Windows).
# No Docker, database, Redis, Qdrant, Clerk account or LLM key. The integration suites that
# need those are listed in TESTING.md.
#
#   SKIP_WEB_BUILD=1   skip the web app's production build (the slowest step)
#   PYTHON=...         the Python 3.12 interpreter to use
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

# Unit tests never need a real key: unset them so a passing run proves it, and use the mock LLM.
unset OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY CLERK_SECRET_KEY
export LLM_PROVIDER=mock
export NEXT_TELEMETRY_DISABLED=1
# Prisma needs a URL to generate its client; nothing connects to it here.
export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@localhost:5432/codesync}"
export DIRECT_URL="${DIRECT_URL:-$DATABASE_URL}"

# --- Node services (npm workspaces) ---------------------------------------------------------------
step "npm ci (workspaces, root lockfile)"
npm ci --no-audit --no-fund || fail "npm ci"

step "prisma generate, and the sync service's schema copy matches prisma/schema.prisma"
npx prisma generate || fail "prisma generate"
npm run prisma:check-schema -w services/sync || fail "sync schema copy (run: npm run prisma:copy-schema -w services/sync)"

step "build api, sync, worker; typecheck web"
npm run build -w services/api || fail "api build"
npm run build -w services/sync || fail "sync build"
npm run build -w services/worker || fail "worker build"
npm run typecheck -w apps/web || fail "web typecheck"

if [ "${SKIP_WEB_BUILD:-0}" = "1" ]; then
  step "web production build: skipped (SKIP_WEB_BUILD=1)"
else
  step "web production build"
  # The Clerk publishable key is inlined at build time. This placeholder (the same one CI uses)
  # is enough to build; signing in needs a real key at run time.
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:-pk_test_ZTJlLXBsYWNlaG9sZGVyLmNsZXJrLmFjY291bnRzLmRldiQ=}" \
    npm run build -w apps/web || fail "web build"
fi

step "code formatter tests (pure functions)"
npx tsx tests/test-format.ts || fail "formatter tests"

# --- AI service (Python) ---------------------------------------------------------------------------
pick_python() {
  for p in ${PYTHON:-} python3.12 python3 python; do
    command -v "$p" >/dev/null 2>&1 || continue
    "$p" -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' 2>/dev/null && { echo "$p"; return; }
  done
  return 1
}
# The AI service is built and tested on Python 3.12 (its Dockerfile and CI); its requirements are
# not pinned, so other versions are not checked here.
PY=$(pick_python) || fail "Python 3.12 not found (set PYTHON=...)"
VENV="$ROOT/.venv"
step "AI service: virtualenv in .venv ($("$PY" --version))"
[ -d "$VENV" ] || "$PY" -m venv "$VENV"
if [ -x "$VENV/bin/python" ]; then VPY="$VENV/bin/python"; else VPY="$VENV/Scripts/python"; fi
"$VPY" -m pip install --quiet --disable-pip-version-check -r services/ai/requirements.txt || fail "pip install"

step "AI service: pytest (mock LLM, stubbed sandbox, in-process Qdrant)"
(cd services/ai && "$VPY" -m pytest -q -p no:cacheprovider tests/) || fail "AI service tests"

printf '\nAll builds and unit tests passed.\n'
