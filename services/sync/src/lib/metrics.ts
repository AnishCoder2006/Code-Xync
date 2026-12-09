/**
 * Sync-node metrics. The node already keeps counters in memory for /health (relay.ts
 * `stats`, persistence.ts `persistStats`); they are exported as observable counters, so
 * the hot path only gains the fan-out counter. No-op when the OpenTelemetry SDK is off.
 */
import { metrics } from "@opentelemetry/api";

const meter = metrics.getMeter("codesync-sync");

/** WebSocket messages sent to local clients by broadcasts. kind: update | awareness */
export const fanoutMessages = meter.createCounter("codesync.sync.fanout.messages", {
  description: "Messages sent to local WebSocket clients by room broadcasts",
});

/** Document/awareness changes received from clients (before fan-out). kind: update | awareness */
export const inboundChanges = meter.createCounter("codesync.sync.inbound.changes", {
  description: "Changes received from local clients that trigger a broadcast",
});

export function registerSyncGauges(src: {
  rooms: () => number;
  clients: () => number;
  relay: Record<string, number>;
  persist: Record<string, number>;
}) {
  meter.createObservableGauge("codesync.sync.rooms", { description: "Rooms loaded on this node" })
    .addCallback((r) => r.observe(src.rooms()));
  meter.createObservableGauge("codesync.sync.clients", { description: "WebSocket clients on this node" })
    .addCallback((r) => r.observe(src.clients()));
  meter.createObservableCounter("codesync.sync.relay.events", { description: "Cross-node relay events (relay.ts stats)" })
    .addCallback((r) => {
      for (const [event, n] of Object.entries(src.relay)) r.observe(n, { event });
    });
  meter.createObservableCounter("codesync.sync.persist.events", { description: "Persistence events (persistence.ts persistStats)" })
    .addCallback((r) => {
      for (const [event, n] of Object.entries(src.persist)) r.observe(n, { event });
    });
}
