/**
 * Worker spans and metrics. The API puts the request's W3C trace context in job.data._otel;
 * the job span continues that trace, so one trace shows
 *   POST /execution -> queue.wait -> container.start -> program.run.
 * No-op (no-op tracer/meter) when the OpenTelemetry SDK was not started.
 */
import { context, propagation, trace, metrics, SpanKind, SpanStatusCode, ROOT_CONTEXT, type Attributes } from "@opentelemetry/api";

const tracer = trace.getTracer("codesync-worker");
const meter = metrics.getMeter("codesync-worker");

const stageDuration = meter.createHistogram("codesync.job.stage.duration", {
  description: "Time spent in each stage of an execution job",
  unit: "s",
  advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120] },
});
const jobsFinished = meter.createCounter("codesync.jobs.finished", {
  description: "Execution jobs finished, by final status",
});

/** Runs `fn` inside a CONSUMER span that continues the trace carried by the job. */
export async function withJobSpan<T extends { status?: string; sandbox?: string }>(
  carrier: Record<string, string> | undefined,
  attributes: Attributes,
  fn: () => Promise<T>
): Promise<T> {
  const parent = propagation.extract(ROOT_CONTEXT, carrier ?? {});
  return tracer.startActiveSpan("job.execute", { kind: SpanKind.CONSUMER, attributes }, parent, async (span) => {
    try {
      const result = await fn();
      span.setAttributes({ "job.status": result.status ?? "unknown", "job.sandbox": result.sandbox ?? "unknown" });
      jobsFinished.add(1, { status: result.status ?? "unknown", language: String(attributes["job.language"] ?? "") });
      return result;
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      jobsFinished.add(1, { status: "error", language: String(attributes["job.language"] ?? "") });
      throw err;
    } finally {
      span.end();
    }
  });
}

type Timing = Record<string, number | string | undefined>;

/**
 * Turns the Phase-6 timing points (dockerRunner.ts writeTiming) into child spans of the
 * active job span and into stage histograms. Spans are created after the fact with
 * explicit start/end times, so the hot path is unchanged.
 */
export function recordStages(t: Timing) {
  const num = (k: string) => (typeof t[k] === "number" ? (t[k] as number) : undefined);
  const attrs = { language: String(t.language ?? ""), sandbox: String(t.sandbox ?? "") };
  const stages: [string, number | undefined, number | undefined][] = [
    ["queue.wait", num("enqueuedAt"), num("pickedAt")],
    ["terminal.ready", num("pickedAt"), num("readyAt")],
    // Fresh containers report the exact moment the program was exec'd (programStartAt);
    // warm ones fall back to first output.
    ["container.start", num("dockerSpawnAt"), num("programStartAt") ?? num("firstOutputAt") ?? num("exitAt")],
    ["program.run", num("programStartAt") ?? num("firstOutputAt"), num("exitAt")],
  ];
  const parent = context.active();
  for (const [name, start, end] of stages) {
    if (start === undefined || end === undefined || end < start) continue;
    tracer.startSpan(name, { startTime: start, attributes: attrs }, parent).end(end);
    stageDuration.record((end - start) / 1000, { stage: name, ...attrs });
  }
}
