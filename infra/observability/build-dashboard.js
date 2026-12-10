/**
 * Dashboard as code: writes dashboards/codesync.json (provisioned into Grafana by
 * docker-compose.observability.yml). Edit the panel list here, then:
 *   node infra/observability/build-dashboard.js
 * Metric names are the Prometheus forms of the OTel instruments in services/*\/src/lib.
 */
const fs = require("fs");
const path = require("path");

const DS = { type: "prometheus", uid: "prometheus" };
const R = "$__rate_interval";
let id = 0;
let y = 0;
const panels = [];

function row(title) {
  panels.push({ type: "row", title, id: ++id, collapsed: false, gridPos: { h: 1, w: 24, x: 0, y: y++ }, panels: [] });
}
/** One row of equal-width time series panels: [title, unit, [[expr, legend], ...]] */
function line(...defs) {
  const w = Math.floor(24 / defs.length);
  defs.forEach(([title, unit, targets, extra = {}], i) => {
    panels.push({
      type: "timeseries",
      id: ++id,
      title,
      datasource: DS,
      gridPos: { h: 8, w, x: i * w, y },
      fieldConfig: { defaults: { unit, custom: { lineWidth: 2, fillOpacity: 8, showPoints: "never" } }, overrides: [] },
      options: { legend: { displayMode: "list", placement: "bottom" }, tooltip: { mode: "multi" } },
      targets: targets.map(([expr, legendFormat], k) => ({ refId: String.fromCharCode(65 + k), datasource: DS, expr, legendFormat })),
      ...extra,
    });
  });
  y += 8;
}

row("API (RED)");
line(
  ["Requests / s by route", "reqps", [[`sum by (http_route, http_response_status_code) (rate(http_server_request_duration_seconds_count{job="codesync-api"}[${R}]))`, "{{http_route}} {{http_response_status_code}}"]]],
  ["p95 latency by route", "s", [[`histogram_quantile(0.95, sum by (le, http_route) (rate(http_server_request_duration_seconds_bucket{job="codesync-api"}[${R}])))`, "{{http_route}}"]]],
  ["5xx ratio", "percentunit", [[`sum(rate(http_server_request_duration_seconds_count{job="codesync-api",http_response_status_code=~"5.."}[${R}])) / clamp_min(sum(rate(http_server_request_duration_seconds_count{job="codesync-api"}[${R}])), 1e-9)`, "5xx"]]],
);

row("Admission control & queue");
line(
  ["Admission rejections / s", "reqps", [[`sum by (reason, route) (rate(codesync_admission_rejected_total[${R}]))`, "{{reason}} ({{route}})"]]],
  ["Jobs enqueued / s", "ops", [[`sum by (kind) (rate(codesync_jobs_enqueued_total[${R}]))`, "{{kind}}"]]],
  ["Queue depth", "short", [[`sum by (state) (codesync_queue_jobs{state=~"waiting|active|delayed"})`, "{{state}}"]]],
);

row("Execution worker (sandbox)");
line(
  ["Job stage p95", "s", [[`histogram_quantile(0.95, sum by (le, stage) (rate(codesync_job_stage_duration_seconds_bucket[${R}])))`, "{{stage}}"]]],
  ["Container start p95 by language / sandbox", "s", [[`histogram_quantile(0.95, sum by (le, language, sandbox) (rate(codesync_job_stage_duration_seconds_bucket{stage="container.start"}[${R}])))`, "{{language}} ({{sandbox}})"]]],
  ["Jobs finished / s by status", "ops", [[`sum by (status) (rate(codesync_jobs_finished_total[${R}]))`, "{{status}}"]]],
);

row("Real-time sync");
line(
  ["Clients per node", "short", [[`sum by (service_instance_id) (codesync_sync_clients)`, "{{service_instance_id}}"]]],
  ["Fan-out messages / s", "ops", [
    [`sum by (kind) (rate(codesync_sync_fanout_messages_total[${R}]))`, "out {{kind}}"],
    [`sum by (kind) (rate(codesync_sync_inbound_changes_total[${R}]))`, "in {{kind}}"],
  ]],
  ["Fan-out amplification (out / in)", "short", [[`sum(rate(codesync_sync_fanout_messages_total[${R}])) / clamp_min(sum(rate(codesync_sync_inbound_changes_total[${R}])), 1e-9)`, "messages per change"]]],
);
line(
  ["Cross-node relay events / s", "ops", [[`sum by (event) (rate(codesync_sync_relay_events_total{event=~"publishedUpdates|receivedUpdates|publishFailures|antiEntropyRounds|redisReconnects"}[${R}]))`, "{{event}}"]]],
  ["Persistence events / s", "ops", [[`sum by (event) (rate(codesync_sync_persist_events_total[${R}]))`, "{{event}}"]]],
  ["Event-loop delay p99", "s", [[`max by (job, service_instance_id) (nodejs_eventloop_delay_p99_seconds)`, "{{job}} {{service_instance_id}}"]]],
);

row("AI fix loop");
line(
  ["LLM p95 latency", "s", [[`histogram_quantile(0.95, sum by (le, model) (rate(codesync_llm_latency_seconds_bucket[${R}])))`, "{{model}}"]]],
  ["LLM spend (USD, 24h)", "currencyUSD", [[`sum by (model) (increase(codesync_llm_cost_usd_total[24h]))`, "{{model}}"]]],
  ["LLM tokens / min", "short", [[`sum by (model) (rate(codesync_llm_tokens_total[${R}])) * 60`, "{{model}}"]]],
);

const dashboard = {
  uid: "codesync-overview",
  title: "CodeSync",
  tags: ["codesync"],
  timezone: "browser",
  schemaVersion: 39,
  refresh: "10s",
  time: { from: "now-30m", to: "now" },
  panels,
};
const out = path.join(__dirname, "dashboards", "codesync.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(dashboard, null, 2) + "\n");
console.log(`wrote ${out} (${panels.filter((p) => p.type !== "row").length} panels)`);
