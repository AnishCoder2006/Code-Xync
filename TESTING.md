# Testing

## One command

From a fresh clone:

```bash
npm test                     # or: bash scripts/test-all.sh
SKIP_WEB_BUILD=1 npm test    # without the web app's production build, the slowest step
```

**You need:** Node.js 20 or newer with npm, Python 3.12, and bash (Git Bash on Windows). No Docker,
Postgres, Redis, Qdrant, Clerk account or LLM key.

**What it runs:**

| Part | Steps | Tests |
|---|---|---|
| Node workspaces | `npm ci`, `prisma generate`, the sync service's schema-copy check | — |
| API, sync, worker | TypeScript build | — (no unit tests; covered by the integration suites below) |
| Web app | Typecheck, production build | — |
| Code formatter | `npx tsx tests/test-format.ts` | Every language: whitespace-only changes, idempotence, exact output, strings and comments untouched |
| AI service | `pytest services/ai/tests` in `.venv/` | 51 tests: chunker, edit applier (all languages), stale check, embedder cache, the fix graph with a mock LLM and a stubbed sandbox, and the Qdrant store in Qdrant's in-process mode |

The script unsets every LLM and Clerk secret key and sets `LLM_PROVIDER=mock` before it runs, so a
pass shows the unit tests need no keys. Prisma gets a placeholder database URL, used only to
generate its client. The web build uses the same placeholder Clerk publishable key as CI.

To run the Qdrant tests against a real server instead: `QDRANT_TEST_URL=http://localhost:6333`.

## Suites that need running services

These are integration tests, not part of `npm test`. Start the development stack first with
`docker compose -f infra/docker/docker-compose.yml up -d` (Postgres, Redis on port 6380, Qdrant), or
use the production stack where noted. CI runs those marked "CI" on every pull request.

| Suite | Command | Needs | CI |
|---|---|---|---|
| Real-browser sync | `cd tests/playwright && NODE_ENV=test npx playwright test` | Postgres, Redis, Chromium | Yes |
| Product UI | `cd tests/playwright && NODE_ENV=test npx playwright test -c playwright.ui.config.ts` | Postgres, Redis, Chromium | No |
| WebSocket protocol | `cd tests/sync-protocol && NODE_ENV=test npx playwright test` | Postgres, Redis | Yes |
| Production build has no test page | `npx tsx tests/test-a4-prod-404.ts` | — | Yes |
| Sandbox attack suite | `npx tsx benchmarks/attacks/run_attacks.ts` | Docker, the sandbox images, Postgres, Redis | Yes |
| Production images build | `docker compose -f infra/docker/docker-compose.prod.yml build` | Docker | Yes |
| Admission control | `NODE_ENV=test npx tsx tests/test-admission-atomic.ts` | Running API, Redis | No |
| Deploy smoke | `bash scripts/deploy-smoke.sh` | Docker, the production stack | No |
| Chaos drill | `bash scripts/chaos.sh` | Docker, the production stack | No |
| AI loop scenarios | `benchmarks/ai-eval/test_loop_scenarios.py` | Running API and worker | No |
| Code search benchmark | `python benchmarks/ai-eval/run_eval.py` | The AI service's Python packages | No |
| AI fix evaluation with a real model | `python benchmarks/ai-eval/run_ai_eval_closed_loop.py` | Running API and worker, and a model: `GEMINI_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, or a local Ollama | No |
| Everything above, with logs | `NODE_ENV=test npx tsx tests/verify-all.ts` | The full stack | No |

**Keys:** signing in to the running app needs a Clerk application (`CLERK_SECRET_KEY`,
`CLERK_PUBLISHABLE_KEY`). AI fixes with a real model need one LLM key; the default `mock` provider
needs none. The production stack needs `INTERNAL_API_SECRET` and refuses to start without it.
See `.env.example`.
