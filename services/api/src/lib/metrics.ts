/**
 * API business metrics. @opentelemetry/api returns no-op instruments when the SDK was not
 * started (lib/telemetry.ts), so these are safe to call in dev and tests.
 */
import { metrics } from "@opentelemetry/api";

const meter = metrics.getMeter("codesync-api");

/** Requests refused before reaching the queue. reason: rate_limited | busy */
export const admissionRejected = meter.createCounter("codesync.admission.rejected", {
  description: "Execution/sandbox requests refused by admission control",
});

/** Jobs accepted into the execution queue. kind: run | batch | sandbox */
export const jobsEnqueued = meter.createCounter("codesync.jobs.enqueued", {
  description: "Jobs added to the code_execution queue",
});

/** Current queue size by BullMQ state, read when metrics are exported. */
export function observeQueue(getCounts: () => Promise<Record<string, number>>) {
  const gauge = meter.createObservableGauge("codesync.queue.jobs", {
    description: "Jobs in the code_execution queue by state",
  });
  gauge.addCallback(async (result) => {
    try {
      const counts = await getCounts();
      for (const [state, n] of Object.entries(counts)) result.observe(n, { state });
    } catch {
      /* Redis down: skip this sample */
    }
  });
}
