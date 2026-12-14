# Architecture

CodeXync is a collaborative code editor. Several people edit the same file at once, anyone with
the right role can run the code in a locked-down container, and an AI assistant can propose a bug
fix that is tested before a person decides whether to apply it.

This document describes the code on `main`. Paths are relative to the repository root.

## The services

| Service | Code | Language | What it does |
|---|---|---|---|
| **Web app** | `apps/web/` | TypeScript (Next.js, React) | The browser UI: landing page, sign-in (Clerk), rooms, the Monaco editor bound to a shared Yjs document, the run terminal (xterm.js), the AI panel with its diff, history, friends, system status and benchmark pages. |
| **API** | `services/api/` | TypeScript (Express) | REST endpoints for rooms, members and roles, runs, AI fixes and search, friends and status. It checks the Clerk session, enforces room roles, admits runs, queues them, and calls the AI service. |
| **Sync nodes** | `services/sync/` | TypeScript (Node.js, `ws`, Yjs) | WebSocket servers that hold each room's Yjs document, relay edits and presence between clients, save documents to Postgres, apply accepted AI patches, and stream run output and typed input. Two nodes run behind a small load balancer (`lb-proxy.ts`). |
| **Worker** | `services/worker/` | TypeScript (BullMQ) | Takes run jobs from the queue and runs the code in a hardened Docker container, either a fresh one or one from a warm pool, then streams the output back. |
| **AI service** | `services/ai/` | Python (FastAPI, LangGraph) | Builds context from the room's code, asks an LLM for a fix, applies it to a copy of the file, has the fix run in the sandbox, and retries on failure. It also indexes code into Qdrant and serves hybrid code search. |
| **Data stores** | `prisma/`, `infra/docker/` | — | Postgres (users, rooms, members, files, runs, AI interactions, snapshots), Redis (pub/sub between sync nodes, admission control, the BullMQ queue, run streams, locks), Qdrant (code search vectors). |
| **Edge** | `infra/docker/nginx.conf` | — | In production, Nginx serves the web app and routes `/api` to the API and `/sync` (WebSockets) to the sync load balancer. |

`infra/docker/` holds the development and production Compose files and one sandbox image per
language. `infra/observability/` holds the Grafana dashboard and the SLO alert rules.

## How a request flows

### Editing together

1. The browser opens a WebSocket to `/sync`. The load balancer sends it to one of the sync nodes.
   The node checks the Clerk session token, which arrives as a query parameter because browsers
   cannot set headers on a WebSocket (`services/sync/src/socketAuth.ts`), and the user's room role.
2. The client and node exchange Yjs state, so the client gets the current document.
3. Each edit is a Yjs update. The node applies it, sends it to the other clients connected to it,
   and publishes it on the room's Redis channel. The other node applies it and sends it to its own
   clients (`services/sync/src/relay.ts`).
4. Pub/sub can drop messages, for example while Redis restarts. Every 15 seconds, and after a
   reconnect, the nodes run an anti-entropy round: they compare Yjs state vectors and send each
   other whatever is missing.
5. Documents are saved to Postgres. A node takes a short Redis lock, merges the stored state into
   its own before writing, and writes with a compare-and-set on the file's `updatedAt`, so one
   node never overwrites another node's newer data (`services/sync/src/persistence.ts`).

Viewers get the document and presence but cannot edit.

### Running code

1. The browser sends `POST /api/execution`. The API checks the user's role in the room.
2. **Admission.** One Redis Lua script checks the user's rate limit and the queue's capacity and
   reserves a slot, atomically (`services/api/src/lib/admission.ts`). A slot is a lease with an
   expiry, so it comes back by itself if a worker crashes.
3. The API adds a BullMQ job. A worker picks it up and starts a container with the language's
   image: no network, read-only root filesystem, all capabilities dropped, `no-new-privileges`, a
   non-root user, and CPU, memory and process limits (`services/worker/src/sandbox/hardening.ts`).
   Node.js and Python jobs can use a pre-started, single-use container from the warm pool.
4. Output is streamed through Redis to the sync node and on to everyone in the room. In
   interactive runs, what the user types goes back the same way to the container's stdin. Only the
   user who started the run can type.
5. The worker records the result and releases the admission lease.

### An AI fix

1. The browser opens a progress stream (`GET /api/ai/progress/:id`, server-sent events) and sends
   `POST /api/ai/fix` with the same ID.
2. The API checks the user's daily AI limit and calls the AI service.
3. The AI service runs a LangGraph state machine (`services/ai/app/agent/graph.py`): build context
   (with code search), generate a fix, apply it to a **copy** of the file, run it in the sandbox
   through the API's internal `/execution/sandbox` endpoint, and let a critic judge the result. On
   failure it retries with the error, at most twice.
4. The result is a diff and a status: `verified` (the tests ran and passed), `unverified_no_test`
   (the fix applied, but there was no test to run), or a failure status. Nothing in the live
   document has changed.
5. A person clicks **Accept**. The API checks that the lines the fix replaces are still exactly as
   they were (a stale-version check), then asks the sync service to apply the patch to the live
   Yjs document (`PATCH /api/ai/:id/accept`). If someone edited those lines in the meantime, the
   patch is refused.

### Code search

When a changed file has been idle for a while, the sync node that holds the edits adds an indexing
event to a Redis stream (`stream:ai_indexing`); events that keep failing go to a dead-letter stream. The AI service splits
the code into functions and classes with tree-sitter, embeds them, and stores them in Qdrant per
room. A search combines keyword and vector results (`services/ai/app/rag/search.py`), and every
query is filtered by room.

## Key design decisions

Short records for five of these are in [docs/decisions/](docs/decisions/).

- **Edits are a CRDT (Yjs).** Concurrent typing merges without conflicts, clients keep working
  offline and merge on reconnect, and any node can apply any update in any order.
  ([ADR 0001](docs/decisions/0001-yjs-with-redis-relay-and-anti-entropy.md))
- **Sync nodes share state through Redis, repaired by anti-entropy.** Pub/sub is fast but can lose
  messages; the periodic state-vector exchange fixes what it drops.
  ([ADR 0001](docs/decisions/0001-yjs-with-redis-relay-and-anti-entropy.md))
- **Saves merge before they write.** Two nodes holding the same room can both save without losing
  each other's edits. ([ADR 0002](docs/decisions/0002-merge-before-write-persistence.md))
- **Admission is one atomic Lua script with leases.** Separate check-then-act round trips let 192
  to 194 of 200 concurrent runs past a limit of 50.
  ([ADR 0003](docs/decisions/0003-atomic-admission-with-leases.md))
- **The AI never edits the live document.** It works on a copy and tests the fix. Only a person's
  Accept, after a stale-version check, changes the document.
  ([ADR 0004](docs/decisions/0004-ai-fixes-tested-on-a-copy-human-accept.md))
- **One function builds every sandbox's hardening flags,** used by both fresh containers and the
  warm pool, so the two cannot drift apart.
  ([ADR 0005](docs/decisions/0005-one-hardening-function-single-use-warm-pool.md))
- **The program is not PID 1 in its container.** The kernel does not deliver default-action
  signals such as SIGXCPU to a namespace's init process, so a shell stays PID 1 and CPU-time limits
  still work (`services/worker/src/sandbox/dockerRunner.ts`).

## Where state lives

| State | Where |
|---|---|
| Users, rooms, members and roles, files, runs, AI interactions, snapshots | Postgres (schema in `prisma/schema.prisma`; the sync service keeps a checked copy) |
| Live documents | In memory on the sync nodes, saved to Postgres |
| Queue, admission leases, rate limits, run output and input, locks, pub/sub | Redis |
| Code search index | Qdrant, one collection, filtered by room |
