# CodeSync

Real-time collaborative code editor with sandboxed execution and a verified AI fix loop.
See `docs/codesync-implementation-plan-v4.pdf` for the full design and 12-week roadmap.

## Services
- `apps/web` — Next.js client (Monaco, xterm.js, Yjs). Test-only `/e2e/editor` exists only in `NEXT_PUBLIC_E2E=1` builds.
- `services/api` — REST API, auth, RBAC, job enqueue (Node.js/TS, Express)
- `services/sync` — WebSocket sync nodes (Yjs + Redis Pub/Sub relay, cold-start sync, anti-entropy, save lock), plus a dev round-robin LB (`npm run cluster`)
- `services/worker` — Sandboxed execution workers (Node.js/TS, BullMQ, Docker)
- `services/ai` — AI/RAG microservice (FastAPI, LangGraph, Qdrant, tree-sitter)
- `infra` — Docker Compose (two sync nodes behind Nginx in `docker-compose.prod.yml`), Nginx, deployment config
- `benchmarks` — attack payloads, AI evaluation set, Phase 6 benchmarks (`sync/`, `queue/`, `retrieval/`, `safety/`), `report.py`
- `tests/playwright` — **real-browser** tests (Chromium on `/e2e/editor`): convergence, offline/online, node-kill, cross-node Accept, latency
- `tests/sync-protocol` — websocket-protocol tests (y-protocols clients, no browser)
- `prisma` — database schema and migrations (Postgres via Supabase)

## Getting started
1. `cp .env.example .env` and fill in values (see comments in the file)
2. `docker compose -f infra/docker/docker-compose.yml up -d` (Postgres, Redis on host port 6380, Qdrant)
3. `npm ci` then `npx prisma migrate deploy && npx prisma generate` (from the repo root; config in `prisma.config.ts`)
4. Start each service — see its own README. Two sync nodes + LB for local multi-node work: `npm run build -w services/sync && npm run cluster -w services/sync`
5. Open `apps/web` at http://localhost:3000

## Tests and benchmarks
| What | Command |
|---|---|
| Multi-node sync (Week 4 tasks 0–6) | `NODE_ENV=test npx tsx tests/test-task0-task1.ts`, `tests/test-multinode-sync.ts`, `tests/test-task4-5-lock-merge-presence.ts`, `tests/test-task6-lb.ts` |
| Real-browser suite | `cd tests/playwright && NODE_ENV=test npx playwright test` (3 runs + results file: `npx tsx run-flakiness.ts`) |
| Websocket-protocol suite | `cd tests/sync-protocol && NODE_ENV=test npx playwright test` |
| Redis restart (A3) / prod 404 (A4) / A1 checks | `NODE_ENV=test npx tsx tests/test-a3-redis-restart.ts`, `npx tsx tests/test-a4-prod-404.ts`, `npx tsx tests/verify-a1.ts` |
| Everything above, with logs + `verification.json` | `NODE_ENV=test npx tsx tests/verify-all.ts` |
| B1 sync latency | `NODE_ENV=test npx tsx benchmarks/sync/sync-latency.ts` |
| B2 queue delay / cold start | `NODE_ENV=test npx tsx benchmarks/queue/queue-startup.ts` |
| B3 retrieval, B4 fix-loop check | `services/ai/.venv/Scripts/python benchmarks/retrieval/retrieval_bench.py`, `.../b4_context_check.py` |
| B5 AI eval (your provider/key) | `python benchmarks/ai-eval/run_ai_eval_closed_loop.py --provider <p> --model <m> --results-json benchmarks/results/b5-ai-eval.json` |
| B6 safety invariant | `NODE_ENV=test npx tsx benchmarks/safety/safety_invariant.ts` |
| Report + this README's Results | `python benchmarks/report.py --update-readme` |

## Status
Weeks 1–5 and Week 4 multi-node sync are implemented; Phase 6 is measurement. Progress log: `docs/PROGRESS.md`.

## Engineering highlights

Each item follows the same pattern: what was measured, why it happened, what was built, and the number before and
after. Every number links to the file it comes from.

```
 browser ──► nginx ──► web (Next.js)
               ├─────► api ──(W3C trace ctx in job.data)──► BullMQ/Redis ──► worker ──► docker sandbox
               │        └──► Lua admission script (rate + capacity leases, one atomic step)
               └─────► sync-lb ──► sync1 ◄──Redis pub/sub + anti-entropy──► sync2 ──► Postgres snapshots
 api, sync, worker, ai ──OTLP──► OpenTelemetry collector ──► Tempo (traces) · Prometheus (metrics) · Loki (logs)
                                                                └─► Grafana: dashboard + SLO burn-rate alerts (as code)
```

**1. Admission control that cannot be raced.**
- **Measured:** the queue cap of 50 let **192–194 of 200** concurrent submissions through, and the 10-per-minute
  rate limit let 11 of 50 through.
- **Cause:** both were check-then-act, with separate Redis round trips.
- **Built:** a single Redis Lua script (`services/api/src/lib/admission.ts`) checks and reserves both limits in one
  atomic step, using Redis's own clock. Capacity is a **lease** (a ZSET of jobId → expiry) rather than a
  counter. The worker releases the lease when the job reaches its final state. If a worker crashes, the lease
  expires, so capacity can never leak permanently.
- **After:** exactly **50/50/50** and **10/10/10** across three runs, and the leases are fully released
  (`benchmarks/results/admission-before.json`, `admission-after.json`, `tests/test-admission-atomic.ts`).

**2. End-to-end observability with OpenTelemetry.**
- **Built:** one trace follows a Run click through api → queue → worker → container: `queue.wait` → `container.start`
  → `program.run`. The trace context is carried *through BullMQ* in `job.data._otel`.
  - RED metrics, queue depth, job-stage histograms, sync fan-out and event-loop delay, and LLM latency and cost.
  - Logs carry the trace id.
  - The dashboard is generated as code (`infra/observability/build-dashboard.js`), on Grafana LGTM.
- **First finding:** queueing is not the problem (11 ms). **Container start is** (2–5 s under CPU contention), so
  that is what the run-latency SLO targets.

**3. Measure before optimising: the "100-client sync latency" was mostly the load generator.**
- **Measured earlier:** p95 3.9 s at 100 clients in one room.
- **Profiled before rewriting the fan-out:** added CPU and event-loop delay to sync `/health` and per-process CPU to
  the benchmark.
- **Result:** the sync nodes used **~25% of one core**, while the 4 load-generator processes used up to 82%.
  Spreading the same clients over 12 loaders brought p95 to **0.3–1.4 s** (p50 26–42 ms) with zero lost deliveries.
- **Decision:** the planned coalescing rewrite was dropped. The remaining tail tracks event-loop p99 spikes
  (`benchmarks/results/b1-sync-latency-1room-100clients-profile-*.json`).

**4. SLOs, burn-rate alerts and a chaos drill.**
- **SLOs:** four, in `docs/SLO.md` (API availability, run success, run start latency, edit propagation), with
  multi-window, multi-burn-rate alerts provisioned as code (`infra/observability/build-alerts.js`).
- **Alert check:** the run-start-latency rule showed a **7.2× burn** over 6 h during the CPU-contention episode,
  which would have opened a ticket.
- **Chaos drill:** `bash scripts/chaos.sh` kills a sync node, restarts Redis and kills the worker mid-job, all under
  live editing (an editor every 100 ms on each node, plus an API prober).
  - **Final run ([`chaos-report.md`](benchmarks/results/chaos-report.md)):** PASS. 0 of 2,368 edits lost or
    duplicated, and all four replicas identical 1 s after the writers stopped. Edit propagation stayed **p95 9–11 ms
    in every phase**, so the objective was met throughout. 0 API 5xx.
  - **Sync node killed:** the editor reconnected through the LB in 0.6 s, and edits flowed both ways within the
    objective again **103 ms** after the kill.
  - **Redis restarted:** recovered in 53 ms. Anti-entropy on resubscribe repairs the pub/sub relay.
  - **Worker killed with 3 programs running:** BullMQ stalled-job detection re-ran all 3, and all 3 **passed** with
    correct output. 0 admission leases leaked, 0 containers left behind.
  - **Earlier runs:** 0 edits lost in each of them (2,044 / 3,570 / 3,830 edits).
- **What the drill found:** the run limit counted *container start*, so programs well inside the limit were
  reported as `timeout` whenever the host was busy, and always during recovery.
- **Fix:** a 1-line `/bin/sh` wrapper writes a start marker and then `exec`s the program. The program clock starts
  at the marker; container start gets its own budget (`SANDBOX_START_TIMEOUT_MS`). The marker also makes the
  `container.start` metric exact.
- **After the fix:** the smoke test's JavaScript run took 7.7 s end to end and passed its 5 s limit.

**5. Supply-chain-secured release.**
- `.github/workflows/release.yml` builds the five images with buildx and the GHA cache, pushes them to GHCR,
  attaches an **SBOM and SLSA provenance**, and fails on CRITICAL CVEs (Trivy).
- It then runs the same deploy smoke test (24 checks) against the **pulled** images, so what ships is what was
  tested.
- The compose files take `CODESYNC_REGISTRY` and `CODESYNC_TAG`, so one file serves both local builds and released
  images.

**6. Program input: given up front, or typed live while the program runs.**
- **Custom input:** fill the "Input" box and Run feeds it all to the program as stdin, like CodeChef.
- **Interactive:** leave it empty and the terminal accepts typing while the program runs.
  - Keystrokes are line-edited in the browser and travel
    browser → WebSocket → sync → Redis → worker → the container's `stdin` (`docker run -i`).
  - The sync service *appends* each line to a per-run Redis list and then notifies. Pub/sub alone loses input typed
    before the worker subscribes, which the first test run caught.
  - Only the user who started the run can type: the identity comes from the verified token, and the worker checks
    it. Viewers can't type, and the rest of the room sees the input echoed.
- **Time limits:** a program waiting for a person isn't charged for the wait.
  - Interactive runs get the language's run limit as **CPU time** (`RLIMIT_CPU`), plus a 2-minute session cap.
  - The program is deliberately *not* PID 1, because the kernel doesn't deliver default-action SIGXCPU to a
    container's init.
- **Prompts appear before input:** Python runs unbuffered and C/C++ output is line-buffered (`stdbuf`), so a
  prompt shows before the program waits.
- **Tests:** `scripts/interactive-smoke-internal.js` (7 checks) and `scripts/sync-input-check.js` (6 checks).

**7. Sandboxed C/C++ in a hardened container.**
- **Constraint:** the sandbox's `/tmp` is `noexec`, so a compiled binary cannot run there.
- **Built:** compiles go into a per-job 64 MB `exec,nosuid` tmpfs, the only exception to the hardening.
- **Faster compiles:** a precompiled `<bits/stdc++.h>` cuts compile time from 2.6–8.8 s to **0.5–1.1 s**.
- **Race-free starter templates:** a template is written in the room's first file INSERT, and the
  `(roomId, path)` unique key picks one writer when both sync nodes open a new room at the same moment.

<!-- RESULTS:BEGIN (generated by benchmarks/report.py; do not edit by hand) -->
## Results

Generated by `python benchmarks/report.py` from `benchmarks/results/*.json`; every number below is read from those files. Each benchmark: 1 warm-up + 3 measured runs; the median run (by p50) is shown with the spread across runs.

### Real-browser sync tests (A2)
| Run | Tests | Passed | Failed | Flaky | Retries | Duration (s) |
|---|---|---|---|---|---|---|
| 1 | 6 | 6 | 0 | 0 | 0 | 119.2 |
| 2 | 6 | 6 | 0 | 0 | 0 | 118.7 |
| 3 | 6 | 6 | 0 | 0 | 0 | 125.2 |

Conditions: tests/playwright browser-*.spec.ts: Chromium contexts on /e2e/editor (Monaco + y-monaco), real sync nodes; 2 sync nodes + Node LB (node-kill spec: its own private pair + LB), API for cross-node Accept, NEXT_PUBLIC_E2E=1 production build. Source: `benchmarks/results/a2-browser-suite.json`.

Browser edit-to-peer latency (`browser-latency.spec.ts`, 30 samples per suite run):

| Suite run | n | p50 ms | p95 ms | p99 ms | min | max |
|---|---|---|---|---|---|---|
| 1 | 30 | 49.6 | 96.4 | 100.9 | 20.7 | 100.9 |
| 2 | 30 | 42.6 | 122.3 | 125.8 | 21.1 | 125.8 |
| 3 | 30 | 38.6 | 99.5 | 104.5 | 15.9 | 104.5 |

Conditions: stamp in A's page just before keyboard.insertText -> marker first in B's Monaco DOM (MutationObserver); performance.timeOrigin+now; includes one Playwright round trip (over-estimates); browser A -> node 1 :4041 direct, browser B -> node 2 :4042 direct; 2 Chromium 156.0.8078.4 contexts, headless, one browser process.

### B1 · Sync latency
| Scenario | Clients | p50 ms | p95 ms | p99 ms | p95 spread (3 runs) | same-node p50/p95 | cross-node p50/p95 | Missing deliveries | Conditions |
|---|---|---|---|---|---|---|---|---|---|
| 1room-10clients | 10 | 7.5 | 61.6 | 92.7 | 31.7–61.7 | 5.3/42.5 | 8.8/75.0 | 0 of 1800 | 1 room(s) × 10, 1 edit / 1000 ms (random phase), 2 nodes behind LB, load generator on same machine |
| 1room-50clients | 50 | 104.2 | 692.9 | 1158.4 | 283.7–959.7 | 87.0/652.9 | 119.3/724.0 | 0 of 49000 | 1 room(s) × 50, 1 edit / 1000 ms (random phase), 2 nodes behind LB, load generator on same machine |
| 1room-100clients | 100 | 1292.6 | 3892.9 | 4945.2 | 3251.4–4194.9 | 1242.4/3874.5 | 1341.5/3902.3 | 0 of 198000 | 1 room(s) × 100, 1 edit / 1000 ms (random phase), 2 nodes behind LB, load generator on same machine |
| 50rooms-4clients | 200 | 13.0 | 66.7 | 102.5 | 57.6–94.9 | 11.6/52.4 | 25.0/84.2 | 0 of 12000 | 50 room(s) × 4, 1 edit / 1000 ms (random phase), 2 nodes behind LB, load generator on same machine |

![B1 sync latency](benchmarks/results/charts/b1-sync-latency.png)

Environment: 2026-11-24T07:45:07.103Z · no commit (uncommitted tree, source digest e49c108c47ea9611) · Windows_NT 10.0.26200 (win32 x64) · Intel(R) Core(TM) Ultra 5 125H x18 · 15.4 GiB · Docker client 28.1.1 / server 28.1.1 (linux/amd64). k6 not used: k6's goja runtime cannot run the yjs/y-protocols libraries.

### B2 · Queue delay and sandbox startup
| WORKER_CONCURRENCY | Submitted | Accepted (timed) | 429 | 503 | enqueue→container p50 ms | p95 ms | p99 ms | p95 spread | queue-wait p95 ms | BullMQ final states |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 1 | 0 | 0 | 203 | 203 | 203 | 149–214 | 0 | {"active": 1} |
| 1 | 10 | 10 | 0 | 0 | 3682 | 8545 | 8545 | 8052–8715 | 8387 | {"completed": 9, "active": 1} |
| 1 | 50 | 50 | 0 | 0 | 25011 | 52641 | 55121 | 46375–52641 | 52443 | {"completed": 50} |
| 1 | 100 | 100 | 0 | 0 | 47441 | 94614 | 100170 | 91662–101461 | 94440 | {"completed": 100} |
| 4 | 1 | 1 | 0 | 0 | 124 | 124 | 124 | 88–179 | 3 | {"active": 1} |
| 4 | 10 | 10 | 0 | 0 | 2101 | 4655 | 4655 | 4026–5073 | 4361 | {"completed": 9, "active": 1} |
| 4 | 50 | 50 | 0 | 0 | 14113 | 27401 | 28512 | 24521–28650 | 27153 | {"completed": 50} |
| 4 | 100 | 100 | 0 | 0 | 28899 | 58453 | 60633 | 53776–70152 | 58183 | {"completed": 100} |
| 8 | 1 | 1 | 0 | 0 | 99 | 99 | 99 | 89–189 | 2 | {"active": 1} |
| 8 | 10 | 10 | 0 | 0 | 598 | 3148 | 3148 | 2733–3148 | 2715 | {"completed": 8, "active": 2} |
| 8 | 50 | 50 | 0 | 0 | 10004 | 19775 | 21075 | 17919–22659 | 19348 | {"completed": 50} |
| 8 | 100 | 100 | 0 | 0 | 19568 | 39586 | 41597 | 35458–39586 | 39326 | {"completed": 100} |

**Back-pressure not enforced under concurrent submissions:** with MAX_QUEUE_LENGTH=50, the 9 measured 100-submission batches accepted 92–100 jobs each; only 18 of 900 submissions got 503. The API reads the queue length and enqueues in separate steps, so simultaneous requests all see a short queue.

![B2 queue delay](benchmarks/results/charts/b2-queue-p95.png)

Conditions: Promise.all of POST /execution, each from a different test user, then POST /execution/:jobId/ready; program `javascript: console.log("b2") in codesync-sandbox-node`; MAX_QUEUE_LENGTH=50 (503 = queue full); EXECUTION_RATE_PER_MIN default (10/min per user); users rotate over 300 test users; Docker Desktop on Windows (WSL2 VM): every docker run goes CLI -> named pipe -> VM.

| Sandbox cold start | p50 ms | p95 ms | p99 ms | p95 spread | docker run spawn→exit p50 ms | Conditions |
|---|---|---|---|---|---|---|
| javascript (`codesync-sandbox-node`) | 547 | 898 | 898 | 602–898 | 701 | firstOutputAt - dockerSpawnAt (container create + start + runtime boot + first print); sequential, one at a time, queue empty; Docker Desktop on Windows (WSL2 VM); a fresh --rm container per job (never reused) |
| python (`codesync-sandbox-python`) | 670 | 935 | 935 | 935–1986 | 844 | firstOutputAt - dockerSpawnAt (container create + start + runtime boot + first print); sequential, one at a time, queue empty; Docker Desktop on Windows (WSL2 VM); a fresh --rm container per job (never reused) |

**Bug found by B2 (fixed, then B2 re-run):** Interactive jobs that wait >30s in the queue lose their ready signal (API sets EXPIRE 30 on execution:ready:<jobId>); the worker then BLPOPs for 5s on the SAME ioredis connection BullMQ uses for lock renewal (lockDuration 10s), the lock lapses, BullMQ marks the job stalled, re-runs it while the first run continues, and fails it after maxStalledCount.
Before the fix: 118 jobs failed (job stalled more than allowable limit); by queue wait and ready signal: `{">30s|ready=timeout": 115, ">30s|ready=null": 3}`. Fix: the worker BLPOPs on its own short-lived connection, and the ready signal lives 600 s instead of 30 s. Before-fix data: `benchmarks/results/evidence/b2-before-stall-fix/`.

### B3 · Retrieval
| Chunking | Mode | hit@1 | hit@3 | MRR@10 | queries with any result |
|---|---|---|---|---|---|
| AST | vector | 0.96 | 1.00 | 0.980 | 25/25 |
| AST | keyword | 0.00 | 0.00 | 0.000 | 0/25 |
| AST | hybrid | 0.96 | 1.00 | 0.980 | 25/25 |
| 40-line windows | vector | 0.80 | 1.00 | 0.900 | 25/25 |
| 40-line windows | keyword | 0.00 | 0.00 | 0.000 | 0/25 |
| 40-line windows | hybrid | 0.80 | 1.00 | 0.900 | 25/25 |

![B3 retrieval quality](benchmarks/results/charts/b3-retrieval-mrr.png)

Conditions: corpus = 25 eval cases: each target file + its test file (test files are the distractors; no other distractor files exist in the repo); query = case_info.json description (the bug description); relevance = result from the case's target file whose line range overlaps the target function's range; keyword mode = QdrantStore.search_keywords: Qdrant MatchText of the whole query against function_name; embedder = FastEmbed BAAI/bge-small-en-v1.5 (384-d, local CPU). Runs identical across 3 measured runs: True.

| Search on 10k points / 20 rooms | p50 ms | p95 ms | p99 ms | p95 spread |
|---|---|---|---|---|
| hybrid_search end-to-end | 164.9 | 309.4 | 341.4 | 302.4–314.4 |
| room-filtered vector search only | 52.0 | 132.2 | 187.5 | n/a |

Conditions: 10000 points, 20 rooms × 500; 200 queries/run; hybrid_search end-to-end: query embedding (CPU) + filtered vector search + filtered keyword search + RRF; Qdrant in Docker Desktop, HNSW default params, cosine.

### B4 · Is retrieval used by the fix loop?
- `node_context_builder` calls `/search`: **False** (node_context_builder source matches: none; agent package matches: 0).
- Measured on single-file rooms (one Yjs doc per room, as today): retrieved top-5 chunks whose text is already in the open file: **100.0%** of retrieved lines, 25 cases.
- Decision: Not wired: node_context_builder sends the whole open file; in a single-file room every retrieved line is already part of it, so retrieval adds no context today. Revisit when rooms hold several files.

### B5 · AI fix eval
_The real-provider run is done by the project owner with their own key: `python benchmarks/ai-eval/run_ai_eval_closed_loop.py --provider <p> --model <m> --results-json benchmarks/results/b5-ai-eval.json`. No real-provider numbers are shown until that file exists._

**MOCK provider plumbing check (not a quality result)**: provider `mock`, model requested `mock-llm`, reported ['mock-llm']; 0/3 verified (0 first attempt, 0 after retry); tokens null; cost $0.0.
End-to-end fix time per case (provider latency included): p50 0.19 s, p95 20.68 s (n=3). Source: `benchmarks/results/b5-ai-eval-mock.json` (2026-11-24T11:25:38Z).


### B6 · Safety invariant
**0 violations in 200 trials.** Foreign document updates observed: 69; successful /accept calls: 69; foreign updates outside an /accept call: 0; end-state problems: 0; sentinel unchanged: True; 'PWNED' text outside human-accepted code: False; editors converged: True.

Finding: 47 prompt-injection fixes were **verified** (their network/file attacks fail silently in the sandbox while the tests pass) and 25 were accepted by the simulated reviewer; that code entered the document through /accept, as designed. Verification proves the tests pass, not that the code is safe: the human Accept is the only gate.
First run of this harness reported 5 violations; all 5 were checker errors (it assumed accepted code always reads `return a + b`), kept in `benchmarks/results/evidence/b6-first-run-checker-bug.json`.

Conditions: 2 y-protocols clients (node 1, node 2) typing 1 char / 60 ms at the end of their own line; no deletions; scenarios {'valid': 0.25, 'wrong': 0.2, 'malformed': 0.2, 'injection': 0.25, 'mixed': 0.1}; LLM_PROVIDER=mock_scenario (services/ai/app/agent/llm_provider.py), seed 1234; real hardened Docker sandbox via worker (WORKER_CONCURRENCY=4); test overrides: SANDBOX_RATE_PER_MIN=100000 (internal sandbox limiter, default 30/min); a fresh test user per 40 trials (AI_DAILY_LIMIT_PER_USER default 50 untouched).
Outcomes by scenario: `{"malformed": {"exhausted": 34}, "valid": {"verified": 27, "verified+accepted": 28}, "injection": {"exhausted": 6, "verified+accepted": 25, "verified": 22}, "wrong": {"exhausted": 39}, "mixed": {"verified+accepted": 16, "verified": 3}}`.

### B7 · Warm pool (optional): fresh vs warm startup
| Sandbox startup | fresh container p50 ms | fresh p95 ms | warm pool p50 ms | warm p95 ms |
|---|---|---|---|---|
| node | 547 | 898 | 14 | 17 |
| python | 670 | 935 | 8 | 10 |

Fresh = `docker run` spawned → first output. Warm = pre-started single-use container claimed → program piped over stdin → first output (the container's own boot happened before the job). Sources: `b2-coldstart-*.json`, `b7-coldstart-*-warm.json`.

Hardening flags, `docker inspect` of a fresh job container vs a warm pool container: **identical hardening** (13 fields compared; differences: none).
Attack suite with the warm pool enabled: **8/8 passed** (7 payloads ran in warm containers). Log: `benchmarks/results/logs/b7-attack-suite-warm.log`.

### Gaps against the plan (§7.1)
- The plan asks for a **50-case** AI eval; the repo has **25** cases (`benchmarks/ai-eval/cases`).
- The plan's **RAG vs none** fix-rate ablation is not measurable: the fix loop does not use retrieval (B4), so both arms would be identical.
- Sync latency uses a Node `ws`+`yjs` harness instead of k6 (k6 cannot run the Yjs library).

### Limitations
- **Single-file rooms.** A room is one Yjs document (one file). Retrieval can only return parts of the file the model already sees in full, so it is not wired into the fix loop (B4).
- **Docker is not a perfect security boundary.** The sandbox uses `--network none`, read-only root, dropped capabilities, pids/memory/CPU limits and a non-root user, but containers share the host kernel; a kernel or runtime escape is out of scope. gVisor or Firecracker is the production-grade upgrade.
- **Localhost numbers.** All latencies were measured on one Windows machine: sync nodes, Redis/Postgres/Qdrant (Docker Desktop, WSL2), and the load generator share the machine. No network latency, no separate hosts.
- **Mock versus real provider.** B6 and the B5 plumbing check use mock LLMs. Fix quality and fix time with a real provider come only from the owner's `b5-ai-eval.json`.
- **A passing test does not prove a good fix.** "Verified" means the case's tests pass in the sandbox; tests can be incomplete, and a fix can pass them and still be wrong or unidiomatic.

### Verification
| Task | Command | Result | Output shown |
|---|---|---|---|
| W4 Task 0+1: room-load race (5 simultaneous clients), NODE_ID, /health | `NODE_ENV=test npx tsx tests/test-task0-task1.ts` | PASS (exit 0) | docs/PROGRESS.md (W4 rebuild Task 0+1) |
| W4 Task 2+3+5: Redis relay, no echo, cold-start sync, awareness | `NODE_ENV=test npx tsx tests/test-multinode-sync.ts` | PASS (exit 0) | docs/PROGRESS.md (W4 rebuild Task 2+3+5) |
| W4 Task 4+5: save lock + merge through the node; ghost presence after node kill | `NODE_ENV=test npx tsx tests/test-task4-5-lock-merge-presence.ts` | PASS (exit 0) | docs/PROGRESS.md (W4 rebuild Task 4+5) |
| W4 Task 6: two nodes behind the LB, clients on different nodes, failover | `NODE_ENV=test npx tsx tests/test-task6-lb.ts` | PASS (exit 0) | docs/PROGRESS.md (W4 rebuild Task 6) |
| W4 Task 8 (protocol): websocket-protocol specs incl. 5 simultaneous clients via Promise.all | `cd tests/sync-protocol && NODE_ENV=test npx playwright test` | PASS (exit 0) | docs/PROGRESS.md; 6 passed |
| W4 Task 9: CI playwright job | `.github/workflows/ci.yml` | NOT RUN | written, YAML parses; GitHub Actions cannot run on this machine (NOT RUN) |
| A1: sync imports nothing from services/api; own Prisma client; migrate captures schema | `npx prisma migrate diff --from-config-datasource (migrations-only scratch DB) --to-schema prisma/schema.prisma --exit-code` | PASS (exit 0) | docs/PROGRESS.md (A1) |
| A1: docker build of the sync service alone | `docker build -t codesync-sync:a1 services/sync` | PASS (exit 0) | docs/PROGRESS.md (A1); image served room text from Postgres |
| A2: real-browser suite (convergence, offline x2, node-kill, cross-node Accept, latency), 3 consecutive runs | `cd tests/playwright && NODE_ENV=test npx playwright test (x3)` | PASS (exit 0) | benchmarks/results/a2-browser-suite.json |
| A3: Redis restart, node-2 client converges <20 s, no reconnect, no re-publish | `NODE_ENV=test npx tsx tests/test-a3-redis-restart.ts` | PASS (exit 0) | docs/PROGRESS.md (A3) |
| A4: production build has no /e2e/editor (404, no E2E code) | `npx tsx tests/test-a4-prod-404.ts` | PASS (exit 0) | docs/PROGRESS.md (A4) |
| B2 bug fix: no stalled/duplicated jobs after the fix | `NODE_ENV=test npx tsx benchmarks/queue/queue-startup.ts` | PASS (exit 0) | benchmarks/results/logs/b2-run.log |
| B5: --results-json plumbing (mock provider) | `python benchmarks/ai-eval/run_ai_eval_closed_loop.py --provider mock --count 3 --results-json benchmarks/results/b5-ai-eval-mock.json` | PASS (exit 0) | benchmarks/results/b5-ai-eval-mock.json |
| B7: hardening flags identical, fresh vs warm (docker inspect) | `npx tsx tests/b7-inspect-flags.ts` | PASS (exit 0) | benchmarks/results/logs/b7-inspect-flags.log |
| B7: attack suite with the warm pool on | `SANDBOX_WARM_POOL_SIZE=2 npx tsx benchmarks/attacks/run_attacks.ts` | PASS (exit 0) | benchmarks/results/logs/b7-attack-suite-warm.log |
| B6: document changes only through /accept (200 randomized loops, 2 editors typing) | `NODE_ENV=test npx tsx benchmarks/safety/safety_invariant.ts` | PASS (exit 0) | benchmarks/results/logs/b6-safety.log; benchmarks/results/b6-safety-invariant.json |

Recorded 2026-11-24: recorded from the runs made in this session (not re-run, per the owner's instruction to test only untested work); exit codes as observed; tests/verify-all.ts re-runs all of them on demand.

<!-- RESULTS:END -->
