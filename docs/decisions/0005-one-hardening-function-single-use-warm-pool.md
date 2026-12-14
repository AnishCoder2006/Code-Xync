# ADR 0005: One function builds every sandbox's flags, and warm containers are single-use

**Status:** accepted (Phase 6, November 2026)

## Context

User code runs in Docker containers that must be locked down. Starting a fresh container takes
hundreds of milliseconds, so a warm pool of pre-started containers was added. Two code paths that
start containers could drift apart, and a reused container could leak one user's files or processes
into the next run.

## Decision

`services/worker/src/sandbox/hardening.ts` is the one place the `docker run` flags are built:
`--network none`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, a non-root
`--user`, size-capped `--tmpfs` mounts, and `--memory`, `--memory-swap`, `--cpus` and
`--pids-limit` from `limits.ts`. Both the fresh-container path (`dockerRunner.ts`) and the warm pool
(`warmPool.ts`) call it. A language can only add one exec-able scratch mount for compiling (C and
C++) and change its memory cap.

Warm containers are **single-use**. Each runs a small bootstrap that waits for the program on
stdin. A claimed container runs exactly one job, exits, is removed by `--rm`, and the pool starts a
new one to replace it.

## Alternatives considered

- **Separate flag lists for each path.** Easy to update one and forget the other.
- **Reusing warm containers.** Faster still, but state from one run could reach the next.

## Consequences

- A warm start takes about 8 ms, against about 670 ms for a fresh container.
- 8 of 8 attack payloads were contained: fork bomb, memory hog, network access and file escapes
  (`benchmarks/attacks/`, run in CI).
- The warm pool covers Node.js and Python only; other languages start a fresh container.
- Docker is not a complete security boundary: containers share the host kernel. gVisor or
  Firecracker would be the stronger option.
