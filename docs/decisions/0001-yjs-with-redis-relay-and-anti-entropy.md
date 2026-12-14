# ADR 0001: Yjs documents on several sync nodes, relayed through Redis and repaired by anti-entropy

**Status:** accepted (Week 4 multi-node rebuild, November 2026; anti-entropy in Phase 6)

## Context

Several people edit the same file at once and must all end up with the same text. One sync server
would be a single point of failure, so rooms must work across more than one node, and clients
connected to different nodes must see each other's edits.

## Decision

Each room's file is a Yjs CRDT document. Edits travel as Yjs updates, which can be applied in any
order and still converge. Every sync node holds the rooms its clients use. Nodes pass updates and
presence to each other over Redis pub/sub, on per-room channels (`services/sync/src/relay.ts`).
Because pub/sub delivers at most once, nodes also run an anti-entropy round every 15 seconds
(`ANTI_ENTROPY_INTERVAL_MS`) and after a Redis reconnect: they exchange state vectors and send what
the other side lacks. A small round-robin load balancer with health checks sits in front
(`services/sync/src/lb-proxy.ts`).

## Alternatives considered

- **A single sync server.** Simpler, but one crash disconnects every room.
- **Pub/sub alone.** Loses edits whenever a message is dropped, for example during a Redis
  restart. Anti-entropy is what makes the relay safe to lose messages.

## Consequences

- Concurrent typing never conflicts, and offline clients merge on reconnect.
- The chaos drill (kill a sync node, restart Redis, kill the worker under live editing) lost 0 of
  2,368 edits ([benchmarks/results/chaos-report.md](../../benchmarks/results/chaos-report.md)).
- Redis is on the edit path between nodes. While it is down, nodes still serve their own clients,
  and anti-entropy catches up afterwards.
- A room is one Yjs document, so a room holds one file.
