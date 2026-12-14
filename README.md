<div align="center">

# CodeXync

**A real-time collaborative code editor with sandboxed execution and an AI assistant that tests its own fixes.**

Write code together like Google Docs, run it in a locked-down container in 11 languages, and accept only AI
changes that actually run.

[![CI](https://github.com/AnishCoder2006/Code-Xync/actions/workflows/ci.yml/badge.svg)](https://github.com/AnishCoder2006/Code-Xync/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-000000?logo=nextdotjs&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-5FA04E?logo=nodedotjs&logoColor=white)
![Python](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-FF4438?logo=redis&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)
![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-000000?logo=opentelemetry&logoColor=white)

[Features](#features) · [Screenshots](#screenshots) · [Architecture](#architecture) ·
[Engineering highlights](#engineering-highlights) · [Quick start](#quick-start) · [Testing](#testing-and-verification)

<br/>

<img src="docs/images/collaboration.png" alt="Two people editing the same C++ file; Raj's cursor and name appear live in Ana's editor" width="900"/>

<sub>Two people in one room: Raj's cursor and edit appear live in Ana's editor, across two sync servers.</sub>

</div>

---

## Features

| | |
|---|---|
| **Real-time collaboration** | CRDT editing (Yjs) with live cursors, presence, and roles (owner, editor, viewer). It keeps working offline and merges on reconnect. |
| **Run code in 11 languages** | Python, JavaScript, TypeScript, C, C++, Java, Ruby, PHP, Perl, Lua and Bash, each in a hardened Docker sandbox: no network, read-only filesystem, non-root user, CPU, memory and process limits. |
| **Input both ways** | Give input up front in the Input box (like CodeChef), or type it live in the terminal while the program runs. |
| **Test cases** | Save inputs with expected outputs per room and run them all in one batch. |
| **Verified AI fixes** | The AI edits a *copy*, runs it in the sandbox, and shows a diff. Nothing changes until a person clicks Accept. |
| **Code search** | Hybrid keyword and semantic search over the room's code (tree-sitter chunks, Qdrant). |
| **Live system status** | A health page for every service, the sync cluster and the run queue. |
| **Production operations** | OpenTelemetry tracing, Grafana dashboards, SLO burn-rate alerts, a chaos drill, and a supply-chain-secured release pipeline. |

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/interactive-run.png" alt="Interactive run"/><br/><b>Interactive run.</b> The program prints a prompt, you type the input, and it answers.</td>
    <td width="50%"><img src="docs/images/custom-input.png" alt="Custom input"/><br/><b>Custom input.</b> The whole input goes in up front, CodeChef style.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/landing.png" alt="Landing page"/><br/><b>Landing page.</b></td>
    <td width="50%"><img src="docs/images/rooms.png" alt="Rooms dashboard"/><br/><b>Rooms.</b> Create a room, or join one with an invite.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/system.png" alt="System status"/><br/><b>System status.</b> Live health of every service and both sync nodes.</td>
    <td width="50%"><img src="docs/images/benchmarks.png" alt="Benchmarks page"/><br/><b>Benchmarks.</b> Measured numbers, published with their conditions.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/history.png" alt="Run history"/><br/><b>History.</b> Every run and AI fix in the room.</td>
    <td width="50%"><img src="docs/images/grafana.png" alt="Grafana dashboard"/><br/><b>Observability.</b> The Grafana dashboard, generated as code.</td>
  </tr>
</table>

<!-- AI fix screenshot: save it as docs/images/ai-fix.png, then uncomment:
<p align="center"><img src="docs/images/ai-fix.png" alt="AI fix proposal" width="900"/><br/>
<sub><b>AI fix.</b> The proposal is tested in the sandbox, then shown as a diff to accept or reject.</sub></p>
-->

## Architecture

```mermaid
flowchart LR
    B[Browser<br/>Next.js · Monaco · Yjs · xterm.js] -->|HTTPS| N[Nginx]
    N --> W[web]
    N -->|/api| A[API<br/>Express · Clerk auth · RBAC]
    N -->|/sync WebSocket| LB[sync-lb]
    LB --> S1[sync1]
    LB --> S2[sync2]
    S1 <-->|pub/sub relay<br/>+ anti-entropy| R[(Redis)]
    S2 <--> R
    S1 & S2 -->|snapshots| P[(PostgreSQL)]
    A -->|Lua admission<br/>rate + capacity| R
    A -->|BullMQ job| R
    R --> WK[Worker]
    WK -->|docker run| SB[[Sandbox containers]]
    A --> AI[AI service<br/>FastAPI · LangGraph]
    AI --> Q[(Qdrant)]
    AI -->|tests the fix| A
```

**How a Run works.**
1. The API admits the run atomically: rate limit and queue capacity are checked in one Redis Lua script.
2. It enqueues a job, and a worker starts a hardened container.
3. Output streams back through Redis and the sync server to everyone in the room.
4. **Interactive input** takes the reverse path: browser → WebSocket → sync → Redis → worker → the container's stdin.

**How collaboration stays consistent.** Every client holds a Yjs CRDT document, and edits are mergeable
operations, so concurrent typing never conflicts. Sync nodes relay edits to each other through Redis pub/sub. An
anti-entropy round, run on reconnect and every 15 s, repairs anything pub/sub dropped.

**Observability.** The API, sync, worker and AI services export OpenTelemetry traces, metrics and logs to Grafana
LGTM (Tempo, Prometheus, Loki). One trace follows a Run click through the API, the queue and the worker into
the container.

## Engineering highlights

Each item was found by measuring, fixed, and measured again. The evidence is linked.

| Problem found | Root cause | What was built | Result |
|---|---|---|---|
| Queue cap of 50 let **192–194 of 200** concurrent runs through | Check-then-act across separate Redis round trips | One **atomic Redis Lua script** for rate limit plus capacity; capacity is a **lease** that the worker releases and that expires if a worker crashes | **Exactly 50 of 200** in every run ([before](benchmarks/results/admission-before.json) / [after](benchmarks/results/admission-after.json)) |
| Run latency was unexplained | No visibility across services | **OpenTelemetry** end to end, with the trace context carried *through the BullMQ job* | Showed that container start (2–5 s), not the queue (11 ms), dominated |
| p95 of 3.9 s at 100 clients in one room | **Profiled first:** the benchmark's own load generator was saturated, not the server (25% of one core) | Per-process CPU and event-loop metrics; the load spread across more processes | p95 **0.3–1.4 s** on the *same* server; a needless rewrite avoided ([profile](benchmarks/results/b1-sync-latency-1room-100clients-profile-12loaders.json)) |
| Correct programs reported as "timeout" under load | The 5 s limit counted container start | A start marker written by a `/bin/sh` wrapper starts the program's clock; container start has its own budget | A 7.7 s end-to-end run passes its 5 s program limit |
| Does it survive failures? | Unknown | A **chaos drill**: kill a sync node, restart Redis, kill the worker mid-job, all under live editing | **0 of 2,368 edits lost**, p95 ≤ 11 ms in every phase, recovery 38–103 ms ([report](benchmarks/results/chaos-report.md)) |
| Is it healthy right now? | No objectives | **4 SLOs** with multi-window burn-rate alerts, written as code | The alert caught a real 7.2× burn during CPU contention ([SLO.md](docs/SLO.md)) |
| Is what ships what was tested? | No release pipeline | **GHCR** release with **SBOM and SLSA provenance**, a **Trivy** gate, and a smoke test run against the *pulled* images | [release.yml](.github/workflows/release.yml) |

<details>
<summary><b>More detail: interactive input, sandbox hardening, C/C++ compilation</b></summary>

<br/>

- **Interactive stdin.** The sync service *appends* typed lines to a per-run Redis list and then notifies the
  worker. Pub/sub alone would drop input typed before the worker subscribes. Only the user who started the run
  can type: their identity comes from the verified token, not from the message.
- **CPU-time limits for interactive runs.** A program waiting for a person isn't charged for the wait: it gets
  `RLIMIT_CPU` plus a 2-minute session cap. The program deliberately doesn't run as PID 1, because the kernel
  doesn't deliver SIGXCPU to a container's init process.
- **Sandbox.** `--network none`, read-only root, `--cap-drop ALL`, `no-new-privileges`, a non-root user, and
  memory, CPU and pids limits. **8 of 8** attack payloads were contained: fork bomb, memory hog, network access
  and file escapes.
- **C/C++.** Compilation happens in a per-job 64 MB `exec,nosuid` tmpfs. A precompiled `<bits/stdc++.h>` cuts
  compile time from 2.6–8.8 s to **0.5–1.1 s**.
- **Race-free room templates.** The starter code is written in the room's first database insert, so a unique
  key picks exactly one writer when both sync nodes open a new room at the same moment.

</details>

## Key numbers

| Metric | Value |
|---|---|
| Edit-to-peer latency, 10 users in one room | **p50 7.5 ms · p95 62 ms** |
| Real-browser edit latency (Chromium to Chromium) | p50 39–50 ms |
| Edits lost in the chaos drill (node kill, Redis restart, worker kill) | **0 of 2,368** |
| AI safety invariant: document changed without a human Accept | **0 of 200** randomized trials |
| Sandbox attack payloads contained | **8 of 8** |
| Code search: the right function ranked first | **96%** (25 cases) |
| Warm-pool sandbox start | 8 ms, vs 670 ms for a fresh container |

All numbers were measured on one laptop, with conditions recorded. Full results: [benchmarks/results/REPORT.md](benchmarks/results/REPORT.md).

## Tech stack

| Layer | Technologies |
|---|---|
| Frontend | Next.js, React, Monaco Editor, Yjs, y-monaco, xterm.js, Tailwind CSS, shadcn/ui, Clerk |
| Real-time | Node.js WebSocket servers, Yjs CRDT, Redis pub/sub, a custom WebSocket-aware load balancer |
| Backend | Express, Prisma, PostgreSQL, BullMQ, Redis Lua scripts |
| Execution | Docker sandboxes (hardened), per-language images, warm container pool |
| AI | FastAPI, LangGraph, Gemini, OpenAI or Anthropic, Qdrant, tree-sitter |
| Operations | Docker Compose, Nginx, OpenTelemetry, Grafana LGTM, GitHub Actions, GHCR, Trivy |

## Quick start

**Prerequisites:** Docker Desktop, Node.js 20+, and a free [Clerk](https://clerk.com) application for sign-in.
An LLM key (Gemini) is optional; without one the AI uses a mock.

```bash
git clone https://github.com/AnishCoder2006/Code-Xync.git
cd Code-Xync
cp .env.example .env        # add your Clerk keys, INTERNAL_API_SECRET, and optionally GEMINI_API_KEY

# build the sandbox images once, then start everything (nginx on http://localhost)
docker compose -f infra/docker/docker-compose.prod.yml --env-file .env --profile sandbox-images build
docker compose -f infra/docker/docker-compose.prod.yml --env-file .env up -d --build
```

Open **http://localhost**. To add Grafana on http://localhost:3001, include
`-f infra/docker/docker-compose.observability.yml` in both commands.

<details>
<summary><b>Development mode (services run separately, with hot reload)</b></summary>

<br/>

1. `docker compose -f infra/docker/docker-compose.yml up -d` (Postgres, Redis on port 6380, Qdrant)
2. `npm ci`, then `npx prisma migrate deploy && npx prisma generate`
3. Start each service; see its own README in [`apps/web`](apps/web), [`services/api`](services/api),
   [`services/sync`](services/sync), [`services/worker`](services/worker) and [`services/ai`](services/ai).
   For two sync nodes behind the load balancer: `npm run build -w services/sync && npm run cluster -w services/sync`.
4. Open http://localhost:3000.

</details>

<details>
<summary><b>Share a temporary public demo link from your machine</b></summary>

<br/>

```powershell
powershell -ExecutionPolicy Bypass -File scripts\demo.ps1        # starts the stack and prints a public HTTPS link
powershell -ExecutionPolicy Bypass -File scripts\demo.ps1 -Stop  # closes the link
```

The script uses a Cloudflare quick tunnel to Nginx only, so internal routes, Grafana and the database stay private.

</details>

## Testing and verification

| Suite | Command | What it proves |
|---|---|---|
| Builds and unit tests, one command | `npm test` | Every service builds and every unit test passes from a fresh clone, with no Docker, database or keys ([TESTING.md](TESTING.md)). |
| Deploy smoke | `bash scripts/deploy-smoke.sh` | A clean production build comes up healthy. Includes 30+ checks: routing, auth, each language, interactive input, leases, the template race. |
| Chaos drill | `bash scripts/chaos.sh` | No edit is lost and every service recovers from node, Redis and worker failures. |
| Real-browser sync | `cd tests/playwright && NODE_ENV=test npx playwright test` | Convergence, offline editing, node kill, cross-node accept (passes 3 runs in a row). |
| Product UI | `cd tests/playwright && NODE_ENV=test npx playwright test -c playwright.ui.config.ts` | Rooms, runs, AI fixes, presence and viewer mode, in Chromium. |
| WebSocket protocol | `cd tests/sync-protocol && NODE_ENV=test npx playwright test` | Sync protocol edge cases, including 5 simultaneous joins. |
| Admission control | `NODE_ENV=test npx tsx tests/test-admission-atomic.ts` | Exact limits under 200 concurrent requests. |
| Everything, with logs | `NODE_ENV=test npx tsx tests/verify-all.ts` | Runs the suites above and writes `verification.json`. |

Benchmarks live in [`benchmarks/`](benchmarks) (sync latency, queue, retrieval, AI eval, safety).
`python benchmarks/report.py` regenerates [REPORT.md](benchmarks/results/REPORT.md) and its charts.
README screenshots are regenerated with `cd tests/playwright && npx tsx screenshots.ts`.

## Project structure

```
apps/web/            Next.js client: editor, terminal, rooms, AI panel, status and benchmark pages
services/api/        REST API: auth, roles, rooms, atomic admission, job enqueue
services/sync/       WebSocket sync nodes, Redis relay, anti-entropy, persistence, load balancer
services/worker/     BullMQ worker: hardened Docker sandbox, interactive stdin, warm pool
services/ai/         FastAPI + LangGraph: retrieval, fix generation, sandbox verification
infra/docker/        Production and dev compose files, Nginx, sandbox images, observability overlay
infra/observability/ Grafana dashboard and SLO alert rules, generated as code
benchmarks/          Load, latency, retrieval, AI eval and safety benchmarks, plus their results
tests/               Integration, real-browser (Playwright) and protocol suites
scripts/             Deploy smoke, chaos drill, demo tunnel
docs/                SLOs, progress log, screenshots
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): the services, how a request flows, and the key decisions
- [docs/decisions/](docs/decisions/): short records of five design decisions
- [TESTING.md](TESTING.md): the one-command test run, and the suites that need running services or keys
- [docs/SLO.md](docs/SLO.md): service level objectives and the alerting policy
- [benchmarks/results/REPORT.md](benchmarks/results/REPORT.md): every benchmark, with its conditions
- [benchmarks/results/chaos-report.md](benchmarks/results/chaos-report.md): the latest chaos drill
- [docs/PROGRESS.md](docs/PROGRESS.md): a dated log of every change and how it was verified
- [PROVENANCE.md](PROVENANCE.md) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): authorship, AI assistance, and third-party material

## Limitations

- **One file per room.** A room is a single Yjs document.
- **Docker isn't a perfect security boundary.** Containers share the host kernel; gVisor or Firecracker is the
  production-grade upgrade.
- **Numbers come from one machine.** All latencies were measured on a single laptop, with no network between
  services.
- **"Verified" means the tests pass.** An AI fix that passes a case's tests can still be incomplete.

## License

Copyright (c) 2026 Anish S H. All rights reserved. See [LICENSE](LICENSE). Third-party material keeps its own
license, as listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

---

<div align="center">
Built by <a href="https://github.com/AnishCoder2006">Anish</a> · <a href="https://anish-sh.vercel.app">Portfolio</a>
</div>
