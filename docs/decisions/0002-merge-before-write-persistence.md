# ADR 0002: Save documents by merging before writing, with a lock and a compare-and-set

**Status:** accepted (Phase 2; multi-node rules in Week 4, November 2026)

## Context

With several sync nodes (ADR 0001), more than one node can hold the same room and want to save it.
If each simply wrote its own copy, the last writer would overwrite edits that only the other node
had.

## Decision

Saving follows four rules (`services/sync/src/persistence.ts`):

1. Take a short Redis lock for the room (`SET ... NX PX 15000`).
2. Read the stored state, merge it into the node's document, then write the merged state. Older
   data never overwrites newer.
3. Make the write a compare-and-set on `ProjectFile.updatedAt`. If another writer got there first,
   re-read, re-merge and retry. This holds even if the lock is unavailable, for example while
   Redis is down.
4. Skip the write when the document holds nothing the stored state lacks.

New rooms get their starter code in the room's first database insert, so a unique key picks exactly
one writer when both nodes open a new room at the same moment.

## Alternatives considered

- **Last writer wins.** Loses edits whenever two nodes save the same room.
- **Only the lock.** A lock alone fails open when Redis is unavailable. The compare-and-set keeps
  saves correct without it.

## Consequences

- Two nodes can save the same room without losing each other's edits, because Yjs merges are
  idempotent and commutative.
- Each save reads before it writes, which costs one extra database round trip.
- Only edits that started on a node mark the room as changed on that node, so indexing events are
  not duplicated across nodes.
