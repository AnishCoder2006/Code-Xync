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
  const queue = new Queue("code_execution", { connection });
  const runJob = async (language, code, stdin) => {
    const jobId = randomUUID();
    await queue.add("run", { roomId: "deploy-smoke", language, code, batch: true, ...(stdin ? { stdin } : {}) },
      { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true });
    let raw = null;
    for (let i = 0; i < 400 && !raw; i++) {
      raw = await connection.get(`execution:result:${jobId}`);
      if (!raw) await new Promise((r) => setTimeout(r, 100));
    }
    return raw ? JSON.parse(raw) : null;
  };
  const show = (res) => (res ? JSON.stringify({ status: res.status, stdout: res.stdout, stderr: res.stderr.slice(0, 160), ms: res.runTimeMs }).slice(0, 400) : "no result in 40s");

  try {
    const res = await runJob("javascript", "console.log('run-' + (6*7))");
    record(!!res && res.status === "passed" && res.stdout.includes("run-42"), "sandbox-run-job", show(res));
  } catch (e) { record(false, "sandbox-run-job", e.message); }

  // C++: compiled into the exec tmpfs (/build) with the precompiled <bits/stdc++.h>; stdin piped.
  try {
    const cpp = "#include <bits/stdc++.h>\nusing namespace std;\nint main(){ios::sync_with_stdio(false);cin.tie(nullptr);long long a,b;cin>>a>>b;cout<<a+b<<'\\n';}\n";
    const res = await runJob("cpp", cpp, "40 2\n");
    record(!!res && res.status === "passed" && res.stdout.trim() === "42", "cpp-run-job", show(res));
  } catch (e) { record(false, "cpp-run-job", e.message); }
  try {
    const res = await runJob("cpp", "int main() { return undefined_name; }\n");
    record(!!res && res.status === "failed" && /error/.test(res.stderr), "cpp-compile-error-reported", show(res));
  } catch (e) { record(false, "cpp-compile-error-reported", e.message); }
  try {
    const res = await runJob("c", "#include <stdio.h>\nint main(void){int a,b;scanf(\"%d %d\",&a,&b);printf(\"%d\\n\",a*b);return 0;}\n", "6 7\n");
    record(!!res && res.status === "passed" && res.stdout.trim() === "42", "c-run-job", show(res));
  } catch (e) { record(false, "c-run-job", e.message); }
  await queue.close();

  // Admission leases (api lib/admission.ts) are released by the worker when jobs finish:
  // every job above is done, so no lease may remain.
  try {
    let n = -1;
    for (let i = 0; i < 20 && n !== 0; i++) {
      n = await connection.zcard("admission:inflight");
      if (n !== 0) await new Promise((r) => setTimeout(r, 250));
    }
    record(n === 0, "admission-leases-released", `inflight=${n}`);
  } catch (e) { record(false, "admission-leases-released", e.message); }
  connection.disconnect();

  // Starter template, race-free: a brand-new C++ room is loaded by BOTH sync nodes at the
  // same moment. Exactly one ProjectFile INSERT wins; both nodes must serve one copy.
  try {
    const { prisma } = require("/repo/services/api/dist/lib/prisma");
    const room = await prisma.room.create({ data: { title: "deploy-smoke template", ownerId: "deploy-smoke", defaultLang: "cpp" } });
    const text = (node) =>
      getJson(`http://${node}:4001/room/${room.id}/text`, { headers: { "x-internal-secret": SECRET } }).then((r) => r.body.content);
    await Promise.all([text("sync1"), text("sync2")]);
    await new Promise((r) => setTimeout(r, 500)); // let the loser apply the winner's state
    const [a, b] = await Promise.all([text("sync1"), text("sync2")]);
    const files = await prisma.projectFile.findMany({ where: { roomId: room.id } });
    const mains = (a.match(/int main\(\)/g) || []).length;
    const ok = a === b && a.startsWith("#include <bits/stdc++.h>") && mains === 1 && files.length === 1 && files[0].path === "main.cpp";
    record(ok, "template-once-across-nodes", JSON.stringify({ sameOnBothNodes: a === b, mainCount: mains, files: files.map((f) => f.path), chars: a.length }));
    await prisma.projectFile.deleteMany({ where: { roomId: room.id } });
    await prisma.room.delete({ where: { id: room.id } });
  } catch (e) { record(false, "template-once-across-nodes", e.message); }

  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL internal-script ${e.stack}`); process.exit(1); });
