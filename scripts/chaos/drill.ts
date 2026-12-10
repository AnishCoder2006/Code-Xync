/**
 * Chaos drill against the production compose stack (started by scripts/chaos.sh).
 *
 * Two Yjs editors (A, B) type into one room through Nginx -> sync-lb -> sync1/sync2,
 * each appending a marker ⟦client.seq.tSend⟧ every 100 ms and reconnecting like a real
 * client (500 ms after a close). An API prober hits GET /api/rooms (401) every 500 ms. Faults:
 *
 *   1. kill the sync node A is connected to, keep it down 15 s, start it again
 *   2. restart Redis (pub/sub relay, BullMQ, admission leases)
 *   3. kill the worker while 3 runs are executing, start it again 5 s later
 *
 * Per fault it reports the longest delivery gap, the time until both directions are
 * back under the 150 ms propagation objective, p95, API errors, and (fault 3) what
 * happened to the in-flight jobs and their admission leases. At the end the writers
 * stop and the drill checks convergence: both clients and both sync nodes hold the same
 * text, containing every marker ever sent (lost = sent - present). It then reads the SLO
 * burn rates from Prometheus and the alert-rule states from Grafana.
 *
 * Writes benchmarks/results/chaos-report.md and chaos-report.json. Exit 1 if an edit
 * was lost, the replicas diverged, or a job/lease did not recover.
 */
import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import { createHash } from "crypto";
import * as path from "path";
import { WebSocket } from "ws";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

const ROOT = path.resolve(__dirname, "../..");
const DC: string[] = JSON.parse(process.env.CHAOS_DC_ARGS || "[]"); // docker compose -p ... -f ... --env-file ...
const HTTP = `http://localhost:${process.env.CHAOS_HTTP_PORT || 8089}`;
const WS = HTTP.replace("http", "ws") + "/sync";
const GRAFANA = `http://localhost:${process.env.CHAOS_GRAFANA_PORT || 3002}`;
const PROM = `${GRAFANA}/api/datasources/proxy/uid/prometheus/api/v1`;
const OBJECTIVE_MS = 150;
const INTERNAL = fs.readFileSync(path.join(__dirname, "internal.js"), "utf8");

const now = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T0 = now();
const rel = (t: number) => ((t - T0) / 1000).toFixed(1) + "s";
const events: Array<{ t: number; what: string }> = [];
const note = (what: string) => {
  events.push({ t: now(), what });
  console.log(`[${rel(now())}] ${what}`);
};

/**
 * Every child process is async: a spawnSync would block this process's event loop, i.e. the
 * editors' WebSocket handling, and the drill would measure itself (seen: p95 of seconds).
 */
function run(cmd: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args);
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    c.stdin.end(input ?? "");
  });
}
async function dc(...args: string[]) {
  const r = await run("docker", ["compose", ...DC, ...args]);
  if (r.code !== 0) throw new Error(`docker compose ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
/** Plain `docker kill/start` on the container: compose CLI calls take seconds and blur fault timing. */
const PROJECT = DC[DC.indexOf("-p") + 1];
async function docker(action: "kill" | "start", service: string) {
  const r = await run("docker", [action, `${PROJECT}-${service}-1`]);
  if (r.code !== 0) throw new Error(`docker ${action} ${service}: ${r.stderr}`);
}
const sandboxesRunning = async () =>
  (await run("docker", ["ps", "--filter", "name=codesync-job-", "-q"])).stdout.trim().split("\n").filter(Boolean).length;

async function internal(...args: string[]): Promise<any> {
  const r = await run("docker", ["compose", ...DC, "exec", "-T", "api", "node", "-", ...args], INTERNAL);
  const line = r.stdout.trim().split("\n").pop() || "{}";
  const j = JSON.parse(line);
  if (r.code !== 0 || j.error) throw new Error(`internal ${args[0]}: ${j.error || r.stderr}`);
  return j;
}

// ---------------------------------------------------------------- editors
const MARKER = /⟦([AB])\.(\d+)\.(\d+)⟧/g;
interface Sample { from: string; to: string; seq: number; sent: number; recv: number }
const samples: Sample[] = [];

class Editor {
  doc = new Y.Doc();
  text = this.doc.getText("content");
  ws: WebSocket | null = null;
  seq = 0;
  connected = false;
  reconnects = 0;
  closed = false;

  constructor(readonly name: "A" | "B", readonly userId: string, readonly roomId: string) {
    this.doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === this.ws || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.send((e) => syncProtocol.writeUpdate(e, u));
    });
    this.text.observe((ev, tr) => {
      if (tr.local) return;
      const t = now();
      for (const d of ev.delta) {
        if (typeof d.insert !== "string") continue;
        for (const m of d.insert.matchAll(MARKER))
          if (m[1] !== this.name) samples.push({ from: m[1], to: this.name, seq: +m[2], sent: +m[3], recv: t });
      }
    });
  }

  private send(write: (e: encoding.Encoder) => void) {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 0);
    write(e);
    this.ws!.send(encoding.toUint8Array(e));
  }

  connect(): Promise<void> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`${WS}/${this.roomId}?token=test-token-${this.userId}&roomId=${this.roomId}`);
      this.ws = ws;
      ws.on("open", () => this.send((e) => syncProtocol.writeSyncStep1(e, this.doc)));
      ws.on("message", (raw: Buffer) => {
        const dec = decoding.createDecoder(new Uint8Array(raw));
        if (decoding.readVarUint(dec) !== 0) return;
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, 0);
        const r = syncProtocol.readSyncMessage(dec, e, this.doc, ws);
        if (encoding.length(e) > 1) ws.send(encoding.toUint8Array(e));
        if (r === syncProtocol.messageYjsSyncStep2 && !this.connected) {
          this.connected = true;
          note(`editor ${this.name} synced`);
          resolve();
        }
      });
      const retry = () => {
        if (this.ws !== ws) return;
        if (this.connected) note(`editor ${this.name} disconnected`);
        this.connected = false;
        if (this.closed) return;
        this.reconnects++;
        setTimeout(() => this.connect().then(resolve), 500);
      };
      ws.on("close", retry);
      ws.on("error", () => ws.terminate());
    });
  }

  /** Real users keep typing while offline; Yjs sends those edits after reconnecting. */
  type() {
    this.seq++;
    this.text.insert(this.text.length, `⟦${this.name}.${this.seq}.${now()}⟧\n`);
  }

  stop() {
    this.closed = true;
    this.ws?.close();
  }
}

// ---------------------------------------------------------------- API prober
const apiProbes: Array<{ t: number; ok: boolean }> = [];
let probing = true;
async function probeApi() {
  while (probing) {
    const t = now();
    // A real route (health checks are excluded from the API's metrics): unauthenticated
    // GET /api/rooms must answer 401. Any non-5xx answer is a good event for the SLO.
    const ok = await fetch(`${HTTP}/api/rooms`, { signal: AbortSignal.timeout(2000) })
      .then((r) => r.status < 500).catch(() => false);
    apiProbes.push({ t, ok });
    await sleep(500);
  }
}

// ---------------------------------------------------------------- analysis
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(1);
};

interface Phase { name: string; fault: string; start: number; faultAt: number; end: number; extra?: any }

function analyse(p: Phase) {
  const inWin = samples.filter((s) => s.recv >= p.start && s.recv < p.end);
  const lat = inWin.map((s) => s.recv - s.sent);
  // Longest stretch without any delivery, counted from the fault.
  const times = [p.faultAt, ...inWin.filter((s) => s.recv >= p.faultAt).map((s) => s.recv).sort((a, b) => a - b), p.end];
  let gap = 0;
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1]);
  // Recovered = both directions delivered an edit typed after the fault within the objective.
  const firstOk = (from: string) =>
    samples.filter((s) => s.from === from && s.sent >= p.faultAt && s.recv - s.sent <= OBJECTIVE_MS)
      .reduce((m, s) => Math.min(m, s.recv), Infinity);
  const rec = Math.max(firstOk("A"), firstOk("B"));
  const probes = apiProbes.filter((x) => x.t >= p.start && x.t < p.end);
  return {
    phase: p.name,
    fault: p.fault,
    delivered: inWin.length,
    p50Ms: pct(lat, 50),
    p95Ms: pct(lat, 95),
    maxMs: lat.length ? Math.round(Math.max(...lat)) : null,
    longestGapMs: p.fault === "none" ? null : Math.round(gap),
    recoveryMs: p.fault === "none" ? null : Number.isFinite(rec) ? Math.round(rec - p.faultAt) : null,
    propagationObjectiveMet: (pct(lat, 95) ?? Infinity) <= OBJECTIVE_MS,
    apiProbes: probes.length,
    apiErrors: probes.filter((x) => !x.ok).length,
    ...p.extra,
  };
}

async function placement(users: string[]): Promise<Record<string, string>> {
  const logs = await dc("logs", "--no-log-prefix", "sync-lb");
  const out: Record<string, string> = {};
  for (const line of logs.split("\n")) {
    const m = /\[lb\] ws \d+ -> (\w+):\d+ .*test-token-([^&\s]+)/.exec(line);
    if (m && users.includes(m[2])) out[m[2]] = m[1];
  }
  return out;
}

async function prom(q: string) {
  const r = await fetch(`${PROM}/query?query=${encodeURIComponent(q)}`).then((x) => x.json()).catch(() => null);
  const v = r?.data?.result?.[0]?.value?.[1];
  return v === undefined ? null : +(+v).toFixed(3);
}

// ---------------------------------------------------------------- the drill
async function main() {
  const roomId = `chaos-${T0}`;
  const [ua, ub] = [`chaos-a-${T0}`, `chaos-b-${T0}`];
  await internal("seed", roomId, ua, ub);
  const A = new Editor("A", ua, roomId);
  const B = new Editor("B", ub, roomId);
  await Promise.all([A.connect(), B.connect()]);
  void probeApi();
  let typing = true;
  const typer = (async () => {
    while (typing) {
      A.type();
      B.type();
      await sleep(100);
    }
  })();

  const phases: Phase[] = [];
  const phase = async (name: string, fault: string, inject: () => Promise<any>, settleMs: number) => {
    const start = now();
    note(`--- ${name}`);
    const faultAt = now();
    const extra = await inject();
    await sleep(settleMs);
    phases.push({ name, fault, start, faultAt, end: now(), extra });
  };

  await sleep(10000); // warm-up (JIT, connection pools, first persistence), not measured
  await phase("baseline", "none", async () => undefined, 20000);

  const where = await placement([ua, ub]);
  const victim = where[ua] || "sync1";
  await phase(`kill ${victim} (A's node), 15 s down`, `docker kill ${victim}; start after 15 s`, async () => {
    note(`placement A=${where[ua]} B=${where[ub]}; killing ${victim}`);
    await docker("kill", victim);
    await sleep(15000);
    await docker("start", victim);
    note(`${victim} started`);
    return { placement: where, victim };
  }, 25000);

  await phase("restart redis", "docker compose restart redis", async () => {
    await dc("restart", "redis");
    note("redis restarted");
  }, 30000);

  await phase("kill worker mid-job", "3 runs executing; docker kill worker; start after 5 s", async () => {
    const child = spawn("docker", ["compose", ...DC, "exec", "-T", "api", "node", "-", "jobs", "3"]);
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    const submitted = new Promise<void>((res) => child.stderr.on("data", (d) => String(d).includes("SUBMITTED") && res()));
    child.stdin.end(INTERNAL);
    await submitted;
    // Kill as soon as a sandbox container is up, i.e. while a program is running.
    let running = 0;
    for (let i = 0; i < 100 && running === 0; i++) {
      running = await sandboxesRunning();
      if (!running) await sleep(100);
    }
    await docker("kill", "worker");
    note(`worker killed with ${running} sandbox container(s) running`);
    await sleep(5000);
    await docker("start", "worker");
    note("worker started");
    await run("docker", ["compose", ...DC, "exec", "-T", "redis", "redis-cli", "SET", "chaos:worker-restarted", String(now())]);
    const result = await new Promise<any>((res) => child.on("close", () => res(JSON.parse(stdout.trim().split("\n").pop() || "{}"))));
    note(`jobs: ${JSON.stringify(result)}`);
    const leftover = await sandboxesRunning();
    return { jobs: result.jobs, inflightAfter: result.inflightAfter, sandboxContainersAtKill: running, sandboxContainersLeftAfter: leftover };
  }, 5000);

  // ---- convergence
  typing = false;
  await typer;
  note("writers stopped; waiting for convergence");
  let server: any = {};
  let converged = false;
  const cStart = now();
  while (now() - cStart < 30000) {
    server = await internal("text", roomId);
    const a = A.text.toString();
    const mine = createHash("sha256").update(a).digest("hex");
    if (a === B.text.toString() && mine === server.sync1.sha && mine === server.sync2.sha) { converged = true; break; }
    await sleep(1000);
  }
  const convergeMs = now() - cStart;
  probing = false;
  const finalText = A.text.toString();
  const present = new Set([...finalText.matchAll(MARKER)].map((m) => `${m[1]}.${m[2]}`));
  const sent = A.seq + B.seq;
  const lost: string[] = [];
  for (const [ed, n] of [["A", A.seq], ["B", B.seq]] as const)
    for (let i = 1; i <= n; i++) if (!present.has(`${ed}.${i}`)) lost.push(`${ed}.${i}`);
  const dupes = [...finalText.matchAll(MARKER)].length - present.size;
  note(`converged=${converged} in ${convergeMs} ms; sent=${sent} present=${present.size} lost=${lost.length} duplicates=${dupes}`);
  A.stop();
  B.stop();

  // ---- SLO burn (metrics are exported every 60 s; wait for one more export)
  note("waiting 65 s for the last metric export");
  await sleep(65000);
  // This stack is minutes old, so rate() over SLO windows has too few points to mean
  // anything. Report the raw SLI event counts Prometheus recorded for this stack instead
  // (fresh volumes: they are exactly the drill's events), which also proves the pipeline.
  const sli = {
    apiRequests: await prom(`sum(http_server_request_duration_seconds_count{job="codesync-api"})`),
    api5xx: await prom(`sum(http_server_request_duration_seconds_count{job="codesync-api",http_response_status_code=~"5.."}) or vector(0)`),
    jobsFinished: await prom(`sum(codesync_jobs_finished_total)`),
    jobsPlatformError: await prom(`sum(codesync_jobs_finished_total{status="error"}) or vector(0)`),
    containerStarts: await prom(`sum(codesync_job_stage_duration_seconds_count{stage="container.start"})`),
    containerStartsWithin2s: await prom(`sum(codesync_job_stage_duration_seconds_bucket{stage="container.start",le="2"})`),
  };
  const burn = {
    apiAvailability10m: await prom(`(sum(rate(http_server_request_duration_seconds_count{job="codesync-api",http_response_status_code=~"5.."}[10m])) or vector(0)) / sum(rate(http_server_request_duration_seconds_count{job="codesync-api"}[10m])) / 0.005`),
    runSuccess10m: await prom(`(sum(rate(codesync_jobs_finished_total{status="error"}[10m])) or vector(0)) / sum(rate(codesync_jobs_finished_total[10m])) / 0.005`),
    runStartLatency10m: await prom(`(sum(rate(codesync_job_stage_duration_seconds_count{stage="container.start"}[10m])) - sum(rate(codesync_job_stage_duration_seconds_bucket{stage="container.start",le="2"}[10m]))) / sum(rate(codesync_job_stage_duration_seconds_count{stage="container.start"}[10m])) / 0.05`),
  };
  const rules = await fetch(`${GRAFANA}/api/prometheus/grafana/api/v1/rules`).then((r) => r.json()).catch(() => null);
  const alerts = (rules?.data?.groups ?? []).flatMap((g: any) => g.rules ?? [])
    .filter((r: any) => String(r.name).startsWith("SLO burn"))
    .map((r: any) => ({ rule: r.name, state: r.state, health: r.health }));

  await internal("cleanup", roomId, ua, ub);

  const results = phases.map(analyse);
  const jobsPhase = results.find((r) => r.jobs);
  const jobsOk = !!jobsPhase && jobsPhase.jobs.every((j: any) => j.status === "passed" && j.stdoutOk) && jobsPhase.inflightAfter === 0;
  const ok = converged && lost.length === 0 && dupes === 0 && jobsOk;
  const report = {
    at: new Date(T0).toISOString(),
    commit: spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim(),
    ok,
    editors: { typingIntervalMs: 100, sent, reconnects: { A: A.reconnects, B: B.reconnects } },
    convergence: { converged, convergeMs, present: present.size, lost: lost.length, lostIds: lost.slice(0, 20), duplicates: dupes },
    phases: results,
    sloEvents: sli,
    sloBurnRates: burn,
    alerts,
    events: events.map((e) => ({ t: rel(e.t), what: e.what })),
  };
  const dir = path.join(ROOT, "benchmarks/results");
  fs.writeFileSync(path.join(dir, "chaos-report.json"), JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "chaos-report.md"), markdown(report));
  console.log(`\nresult: ${ok ? "PASS" : "FAIL"}  (benchmarks/results/chaos-report.md)`);
  process.exit(ok ? 0 : 1);
}

const ratio = (all: number | null, bad: number | null) =>
  all ? `${(100 * (1 - (bad ?? 0) / all)).toFixed(1)}%` : "-";

function markdown(r: any) {
  const row = (p: any) =>
    `| ${p.phase} | ${p.delivered} | ${p.p95Ms ?? "-"} | ${p.maxMs ?? "-"} | ${p.longestGapMs ?? "-"} | ${p.recoveryMs ?? "-"} | ${p.propagationObjectiveMet ? "met" : "**missed**"} | ${p.apiErrors}/${p.apiProbes} |`;
  const jobs = r.phases.find((p: any) => p.jobs);
  return `# Chaos drill report

Generated by \`bash scripts/chaos.sh\` (\`scripts/chaos/drill.ts\`) on ${r.at}, commit \`${r.commit}\`.
Stack: production compose (nginx, sync-lb, sync1+sync2, api, worker, redis, postgres) + Grafana LGTM.
Load: two Yjs editors in one room typing an edit every ${r.editors.typingIntervalMs} ms each, reconnecting 500 ms
after a close, plus an API probe (unauthenticated \`GET /api/rooms\` -> 401) every 500 ms. Objective: edit propagation p95 <= ${OBJECTIVE_MS} ms (docs/SLO.md).

**Result: ${r.ok ? "PASS" : "FAIL"}**: ${r.convergence.lost} of ${r.editors.sent} edits lost, ${r.convergence.duplicates} duplicated;
replicas (both editors, sync1, sync2) ${r.convergence.converged ? `identical ${r.convergence.convergeMs} ms after the writers stopped` : "**did not converge** within 30 s"}.

| Phase | Edits delivered | p95 ms | max ms | Longest gap ms | Recovery ms | Propagation SLO | API errors |
|---|---|---|---|---|---|---|---|
${r.phases.map(row).join("\n")}

- **Longest gap**: longest time after the fault with no edit delivered in either direction.
- **Recovery**: time from the fault until edits typed after it flow both ways within ${OBJECTIVE_MS} ms again.
- Reconnects: editor A ${r.editors.reconnects.A}, editor B ${r.editors.reconnects.B}.

## Worker killed mid-job

${jobs ? `${jobs.sandboxContainersAtKill} sandbox container(s) were running when the worker was killed.

| Job | Final status | Correct output | Attempts | Time to result ms | Container start ms (final attempt) |
|---|---|---|---|---|---|
${jobs.jobs.map((j: any) => `| ${j.jobId.slice(0, 8)} | ${j.status} | ${j.stdoutOk ? "yes" : "no"} | ${j.attemptsMade} | ${j.doneMs ?? "-"} | ${j.containerStartMs ?? "-"} |`).join("\n")}

Admission leases still held afterwards: **${jobs.inflightAfter}**. Sandbox containers left on the host: ${jobs.sandboxContainersLeftAfter}.` : "not run"}

## SLI events recorded by Prometheus for this stack

The stack is minutes old, so burn rates over the alert windows (5 m to 6 h) are not meaningful yet. These are the raw
good/valid counts behind each SLO (fresh volumes, so exactly the drill's events):

| SLO | Bad / valid events | Good ratio |
|---|---|---|
| API availability (99.5%) | ${r.sloEvents.api5xx ?? "?"} 5xx / ${r.sloEvents.apiRequests ?? "no data"} requests | ${ratio(r.sloEvents.apiRequests, r.sloEvents.api5xx)} |
| Run success (99.5%) | ${r.sloEvents.jobsPlatformError ?? "?"} platform errors / ${r.sloEvents.jobsFinished ?? "no data"} runs | ${ratio(r.sloEvents.jobsFinished, r.sloEvents.jobsPlatformError)} |
| Run start latency (95% <= 2 s) | ${(r.sloEvents.containerStarts ?? 0) - (r.sloEvents.containerStartsWithin2s ?? 0)} slower than 2 s / ${r.sloEvents.containerStarts ?? "no data"} container starts | ${ratio(r.sloEvents.containerStarts, (r.sloEvents.containerStarts ?? 0) - (r.sloEvents.containerStartsWithin2s ?? 0))} |

## Alert rules after the drill (Grafana)

| Rule | State | Health |
|---|---|---|
${r.alerts.map((a: any) => `| ${a.rule} | ${a.state} | ${a.health} |`).join("\n") || "| (none loaded) | | |"}

## Timeline

${r.events.map((e: any) => `- \`${e.t}\` ${e.what}`).join("\n")}
`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
