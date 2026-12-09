/**
 * In-network half of scripts/deploy-smoke.sh. Piped into the api container
 * (`docker compose exec -T api node -`), so it runs with the API's env and node_modules.
 * Prints one "PASS|FAIL <check> <detail>" line per check; exits 1 if any failed.
 */
const { Queue } = require("bullmq");
const Redis = require("ioredis");
const { randomUUID } = require("crypto");

const SECRET = process.env.INTERNAL_API_SECRET;
const results = [];
const record = (ok, name, detail) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};

async function getJson(url, init) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

async function main() {
  // Both sync nodes healthy behind the project's LB, with distinct node ids.
  try {
    const { body } = await getJson("http://sync-lb:4000/__lb/status");
    const ids = Array.isArray(body) ? body.filter((b) => b.healthy).map((b) => b.nodeId).sort() : [];
    record(ids.length === 2 && ids[0] !== ids[1], "sync-lb-backends", JSON.stringify(ids));
  } catch (e) { record(false, "sync-lb-backends", e.message); }

  try {
    const { status, body } = await getJson("http://ai:8000/health");
    record(status === 200 && body.ok === true, "ai-health", JSON.stringify(body));
  } catch (e) { record(false, "ai-health", e.message); }

  // Snapshot job (AI test path): a DIRECTORY mounted at /app, two files importing each
  // other. Proves plan 3.1a (host path + permissions for uid 10001) inside compose.
  try {
    const { status, body } = await getJson("http://127.0.0.1:4000/execution/sandbox", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": SECRET },
      body: JSON.stringify({
        roomId: "deploy-smoke",
        language: "python",
        command: ["python3", "main.py"],
        files: {
          "main.py": "from helper import msg\nprint(msg())\n",
          "helper.py": "def msg():\n    return 'snapshot-ok'\n",
        },
      }),
    });
    const ok = status === 200 && body.status === "passed" && String(body.stdout).includes("snapshot-ok");
    record(ok, "sandbox-snapshot-job", JSON.stringify({ status, ...body }).slice(0, 400));
  } catch (e) { record(false, "sandbox-snapshot-job", e.message); }

  // Interactive run path (single FILE mounted), enqueued like the API does; batch:true
  // skips the terminal-ready wait. Read the result the worker writes to Redis.
  const connection = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
  try {
    const queue = new Queue("code_execution", { connection });
    const jobId = randomUUID();
    await queue.add("run", { roomId: "deploy-smoke", language: "javascript", code: "console.log('run-' + (6*7))", batch: true },
      { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true });
    let raw = null;
    for (let i = 0; i < 300 && !raw; i++) {
      raw = await connection.get(`execution:result:${jobId}`);
      if (!raw) await new Promise((r) => setTimeout(r, 100));
    }
    const res = raw ? JSON.parse(raw) : null;
    record(!!res && res.status === "passed" && res.stdout.includes("run-42"), "sandbox-run-job",
      res ? JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr, sandbox: res.sandbox }).slice(0, 400) : "no result in 30s");
    await queue.close();
  } catch (e) { record(false, "sandbox-run-job", e.message); }
  connection.disconnect();

  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL internal-script ${e.stack}`); process.exit(1); });
