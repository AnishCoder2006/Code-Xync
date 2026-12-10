"""
OpenTelemetry for the AI service: FastAPI server spans (joining the API's trace through the
traceparent header), urllib client spans (LLM providers, the API sandbox call), and LLM
metrics. A no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set; the `opentelemetry` imports are
deferred so dev/tests without the packages keep working.
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any, Iterator

_enabled = False
_tracer: Any = None
_llm_latency: Any = None
_llm_cost: Any = None
_llm_tokens: Any = None


def setup(app: Any) -> None:
    global _enabled, _tracer, _llm_latency, _llm_cost, _llm_tokens
    if not os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return
    from opentelemetry import metrics, trace
    from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
    from opentelemetry.instrumentation.urllib import URLLibInstrumentor
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    resource = Resource.create({"service.name": os.getenv("OTEL_SERVICE_NAME", "codesync-ai")})
    tp = TracerProvider(resource=resource)
    tp.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(tp)
    metrics.set_meter_provider(
        MeterProvider(resource=resource, metric_readers=[PeriodicExportingMetricReader(OTLPMetricExporter(), export_interval_millis=10000)])
    )
    FastAPIInstrumentor.instrument_app(app, excluded_urls="health")
    URLLibInstrumentor().instrument()

    _tracer = trace.get_tracer("codesync-ai")
    meter = metrics.get_meter("codesync-ai")
    _llm_latency = meter.create_histogram("codesync.llm.latency", unit="s", description="LLM call latency")
    _llm_cost = meter.create_counter("codesync.llm.cost.usd", description="Estimated LLM spend in USD")
    _llm_tokens = meter.create_counter("codesync.llm.tokens", description="LLM tokens used")
    _enabled = True


@contextmanager
def llm_span(provider: str, attempt: int) -> Iterator[Any]:
    """Span around one LLM call; call .done(resp) on the yielded recorder with the response."""

    class _Recorder:
        def done(self, resp: Any) -> None:
            if not _enabled:
                return
            attrs = {"provider": provider, "model": str(resp.model)}
            span.set_attributes({
                "llm.model": str(resp.model),
                "llm.latency_ms": float(resp.latency_ms or 0.0),
                "llm.cost_usd": float(resp.cost_usd or 0.0),
                "llm.tokens.total": int(resp.total_tokens or 0),
            })
            _llm_latency.record(float(resp.latency_ms or 0.0) / 1000.0, attrs)
            _llm_cost.add(float(resp.cost_usd or 0.0), attrs)
            _llm_tokens.add(int(resp.total_tokens or 0), attrs)

    if not _enabled:
        yield _Recorder()
        return
    with _tracer.start_as_current_span("llm.generate", attributes={"llm.provider": provider, "llm.attempt": attempt}) as span:
        yield _Recorder()
