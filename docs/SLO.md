# Service level objectives

Four user-facing promises. Each has an SLI (what is measured, and where), an objective over a rolling 30 days, and an
error budget. Three are alerted on from Prometheus with multi-window burn-rate rules. The fourth (edit propagation)
is measured from the client's side by the chaos drill and the sync benchmark.

| SLO | SLI (good events / valid events) | Objective | Budget per 30 days |
|---|---|---|---|
| <a id="api-availability"></a>**API availability** | API responses that are not 5xx / all API responses | 99.5% | 0.5% of requests (~3.6 h of total outage) |
| <a id="run-success"></a>**Run success** | runs that end without a platform error / all runs | 99.5% | 0.5% of runs |
| <a id="run-start-latency"></a>**Run start latency** | runs whose container starts within 2 s / all runs | 95% | 5% of runs |
| <a id="edit-propagation"></a>**Edit propagation** | p95 time from an edit on one client to its arrival on another client in the same room | p95 <= 150 ms in 99% of 5-minute windows | 1% of windows (~7 h) |

## What counts as good

- **API availability.** Source: `http_server_request_duration_seconds_count{job="codesync-api"}` (OpenTelemetry HTTP
  instrumentation). 4xx responses count as good. A 401, 429 or 503 from admission control is the API working
  as designed.
- **Run success.** Source: `codesync_jobs_finished_total{status}` (worker). Only `status="error"` is bad, meaning the
  worker itself failed (Docker, database or Redis). A program that exits non-zero, times out or is killed for
  exceeding a limit still got correct service.
- **Run start latency.** Source: `codesync_job_stage_duration_seconds{stage="container.start"}` (worker; histogram
  bucket `le="2"`). This SLO is chosen because the Day-1 traces showed that container start, not queueing, dominates
  run latency (queue wait about 11 ms, container start 2–5 s under CPU contention).
- **Edit propagation.** The server cannot see the end-to-end path, so it is measured where users feel it: by Yjs
  clients that timestamp markers (`benchmarks/sync/sync-latency.ts`, `scripts/chaos/drill.ts`). In a real
  deployment the same probe would run continuously as a synthetic monitor. Within this project it is run on
  demand.

## Alerting: multi-window, multi-burn-rate

Rules are code: `infra/observability/build-alerts.js` generates `infra/observability/provisioning/alerts.yaml`,
and Grafana loads it at start (`docker-compose.observability.yml`). The policy follows the Google SRE workbook,
chapter 5:

| Alert | Fires when the burn rate is above... | ...over both windows | Budget spent at that rate | Severity |
|---|---|---|---|---|
| fast burn | 14.4 | 1 h and 5 m | 2% in 1 h | page |
| slow burn | 6 | 6 h and 30 m | 5% in 6 h | ticket |

`burn rate = (bad / valid) / (1 - objective)`. A burn rate of 1 spends the budget exactly in 30 days.

- **Why the long window:** a one-minute blip does not page anyone.
- **Why the short window:** the alert clears within minutes of the fix, not an hour later.
- **Why both:** together they keep precision and recall high without hand-tuned `for:` durations.

Example (run start latency, fast burn):

```promql
( (sum(rate(codesync_job_stage_duration_seconds_count{stage="container.start"}[1h]))
   - sum(rate(codesync_job_stage_duration_seconds_bucket{stage="container.start",le="2"}[1h])))
  / sum(rate(codesync_job_stage_duration_seconds_count{stage="container.start"}[1h])) / 0.05 > 14.4 )
and ( ...same over [5m]... > 14.4 )
```

## Measured so far

- **Run start latency was already burning at 7.2x over 6 h** on the developer machine. A k3d cluster was using
  588% CPU at the time, and container starts took up to 5 s (Prometheus, before the noisy neighbour was stopped).
  That rate would trip the slow-burn alert. The alert catches the real problem the traces found.
- **Behaviour under faults:** see `benchmarks/results/chaos-report.md`. It covers a sync node killed, Redis
  restarted, and the worker killed mid-job, all under live editing. For each fault it records recovery time,
  lost edits and burn rates.
- **Edit propagation at 100 clients in one room:** p50 26–42 ms, p95 0.3–1.4 s when the load generator is not
  saturated (`b1-sync-latency-1room-100clients-profile-12loaders.json`). At that size the objective is **not**
  met. Ten clients meet it (p95 62 ms). The sync nodes use about 25% of one core, so the next step is the tail
  (event-loop p99 spikes of 32–115 ms), not raw throughput.

## Error-budget policy

- **Budget left:** feature work continues.
- **Budget exhausted for an SLO:** changes that touch that path need a reliability fix or a rollback plan first.
  The next sprint's first item is the top contributor, which can be read from the dashboard panels next to the
  SLO (queue wait, container start by language, event-loop delay).
