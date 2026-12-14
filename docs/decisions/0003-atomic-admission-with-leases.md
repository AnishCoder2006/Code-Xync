# ADR 0003: Admit runs with one atomic Redis Lua script, and count capacity as leases

**Status:** accepted (Day 2a of the measurement phase, December 2026)

## Context

Runs are rate-limited per user and the queue has a capacity cap. The first version checked and then
acted in separate Redis round trips. Measured with 200 concurrent runs against a queue cap of 50,
192 to 194 were admitted in each of three rounds
([admission-before.json](../../benchmarks/results/admission-before.json)): every request read the
same "not full yet" state before any of them wrote. The rate limit had the same check-then-act
shape.

## Decision

One Lua script checks and reserves both the rate limit and the queue capacity. Redis runs a script
atomically, so no other command can interleave (`services/api/src/lib/admission.ts`).

Capacity is tracked as **leases**, not as a counter: a sorted set holds each in-flight job with an
expiry time. The worker removes a job's lease when the job finishes. If a worker dies without doing
so, the lease expires and the capacity comes back by itself.

## Alternatives considered

- **Check, then act, in separate round trips.** The measured race above.
- **A counter incremented on admit and decremented on finish.** Leaks one slot forever each time a
  worker crashes mid-job.

## Consequences

- Exactly 50 of 200 concurrent runs are admitted, in every measured run
  ([before](../../benchmarks/results/admission-before.json) /
  [after](../../benchmarks/results/admission-after.json)); `tests/test-admission-atomic.ts` checks it.
- The admission logic lives in Lua inside a TypeScript file, so it is tested through Redis rather
  than by unit tests.
- A crashed worker's slot is unavailable until its lease expires.
