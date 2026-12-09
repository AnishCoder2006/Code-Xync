/**
 * OpenTelemetry bootstrap (traces + metrics over OTLP/HTTP).
 *
 * Loaded BEFORE the app with `node --require ./dist/lib/telemetry.js dist/index.js`, so the
 * auto-instrumentations can patch http/express/ioredis/pg/pino before they are imported.
 * A no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set: dev and the test suites are unchanged.
 *
 * Same file in services/api, services/worker and services/sync (sync's image is built from
 * its own folder, so a shared workspace package would break its self-contained build).
 */
import * as os from "os";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

const IGNORED_PATHS = new Set(["/health", "/nginx-health"]);

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || "codesync",
      // sync1/sync2 (NODE_ID) so per-node panels are readable; otherwise the container.
      "service.instance.id": process.env.NODE_ID || os.hostname(),
      "host.name": os.hostname(),
    }),
    // The default detectors would replace service.instance.id with a random UUID.
    autoDetectResources: false,
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL || 10000),
      }),
    ],
    instrumentations: [
      getNodeAutoInstrumentations({
        // Noise without value here.
        "@opentelemetry/instrumentation-fs": { enabled: false },
        "@opentelemetry/instrumentation-dns": { enabled: false },
        "@opentelemetry/instrumentation-net": { enabled: false },
        // Health probes every few seconds would drown real traffic.
        "@opentelemetry/instrumentation-http": {
          ignoreIncomingRequestHook: (req) => IGNORED_PATHS.has((req.url || "").split("?")[0]),
        },
        // BullMQ polls Redis constantly; only record commands that belong to a request/job.
        "@opentelemetry/instrumentation-ioredis": { requireParentSpan: true },
        "@opentelemetry/instrumentation-pg": { requireParentSpan: true },
      }),
    ],
  });
  sdk.start();
}
