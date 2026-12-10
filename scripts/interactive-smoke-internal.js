/**
 * Interactive-run checks, in-network half (piped into the api container, like
 * deploy-smoke-internal.js). Enqueues runs exactly as POST /execution does for a run with no
 * input (interactive: true), then plays the sync service's role: it appends typed input to
 * execution:stdin:<job>, notifies on room:<room>:execution:<job>:stdin, and reads the output
 * channel. Input sent before the run even starts must not be lost (multi-line-then-eof).
 * Prints one PASS/FAIL line per check; exits 1 if any failed.
 */
const { Queue } = require("bullmq");
const Redis = require("ioredis");
const { randomUUID } = require("crypto");

const results = [];
const record = (ok, name, detail) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OWNER = "interactive-smoke-owner";
const ROOM = "interactive-smoke";

async function main() {
  const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue("code_execution", { connection: redis });

  /**
   * Starts an interactive run, then drives it: `script` is a list of
   * [waitForOutputRegex | null, message] steps. Returns everything seen on the channel.
   */
  async function session(language, code, script, { timeoutMs = 60000 } = {}) {
    const jobId = randomUUID();
    const channel = `room:${ROOM}:execution:${jobId}`;
    const sub = redis.duplicate();
    const events = [];
    let out = "";
    let end = null;
    sub.on("message", (_c, raw) => {
      const m = JSON.parse(raw);
      events.push(m);
      if (m.type === "stdout" || m.type === "stderr") out += m.data;
      if (m.type === "end") end = m;
    });
    await sub.subscribe(channel);
    const t0 = Date.now();
    await queue.add("run", { roomId: ROOM, language, code, userId: OWNER, interactive: true, skipReady: true },
      { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true });
    // Exactly what the sync service does: append to the run's input list, then notify.
    const send = (m) => redis.multi().rpush(`execution:stdin:${jobId}`, JSON.stringify({ clientId: "smoke", ...m }))
      .expire(`execution:stdin:${jobId}`, 600).publish(`${channel}:stdin`, "1").exec();
    for (const [waitFor, msg] of script) {
      while (waitFor && !waitFor.test(out) && !end && Date.now() - t0 < timeoutMs) await sleep(50);
      await send(msg);
      await sleep(150);
    }
    while (!end && Date.now() - t0 < timeoutMs) await sleep(100);
    sub.disconnect();
    return { out, end, events, ms: Date.now() - t0 };
  }
  const show = (r) => JSON.stringify({ out: r.out.slice(0, 200), end: r.end, ms: r.ms });

  // 1. Python: the prompt arrives BEFORE any input is sent (unbuffered), then input is read.
  try {
    const r = await session("python", 'n = int(input("n? "))\nprint("double:", n * 2)\n', [
      [/n\? /, { userId: OWNER, type: "stdin", data: "21\n" }],
    ]);
    const echoed = r.events.some((e) => e.type === "input" && e.data === "21\n");
    record(r.end?.code === 0 && /double: 42/.test(r.out) && echoed, "python-prompt-then-input", show(r));
  } catch (e) { record(false, "python-prompt-then-input", e.message); }

  // 2. Only the user who started the run can type: another user's input is ignored.
  try {
    const r = await session("python", "print(input())\n", [
      [/^/, { userId: "someone-else", type: "stdin", data: "intruder\n" }],
      [null, { userId: OWNER, type: "stdin", data: "owner\n" }],
    ]);
    record(r.end?.code === 0 && r.out.trim() === "owner", "only-owner-can-type", show(r));
  } catch (e) { record(false, "only-owner-can-type", e.message); }

  // 3. Several lines, then Ctrl+D (EOF): the program reads until end of input.
  try {
    const r = await session("python", "import sys\nlines = sys.stdin.read().split()\nprint(sum(map(int, lines)))\n", [
      [null, { userId: OWNER, type: "stdin", data: "1 2\n" }],
      [null, { userId: OWNER, type: "stdin", data: "3 4\n" }],
      [null, { userId: OWNER, type: "eof" }],
    ]);
    record(r.end?.code === 0 && r.out.trim() === "10" && r.events.some((e) => e.type === "input-eof"), "multi-line-then-eof", show(r));
  } catch (e) { record(false, "multi-line-then-eof", e.message); }

  // 4. C++ (compiled): a prompt line shows before the program waits (stdbuf -oL), cin reads.
  try {
    const cpp = '#include <bits/stdc++.h>\nusing namespace std;\nint main(){int a,b; printf("a b?\\n"); cin>>a>>b; cout<<a+b<<"\\n";}\n';
    const r = await session("cpp", cpp, [[/a b\?/, { userId: OWNER, type: "stdin", data: "40 2\n" }]]);
    record(r.end?.code === 0 && /a b\?\s*42/.test(r.out), "cpp-prompt-then-input", show(r));
  } catch (e) { record(false, "cpp-prompt-then-input", e.message); }

  // 5. Waiting for input is NOT the 5 s run limit: answer after 7 s, still passes.
  try {
    const r = await session("python", 'print("ready", flush=True)\nprint("got", input())\n', [
      [/ready/, { userId: OWNER, type: "stdin", data: "late\n" }],
    ].map(([w, m]) => [w, m]), { timeoutMs: 60000 });
    // (the 7 s pause is inserted below by a second session, to keep this one fast)
    record(r.end?.code === 0 && /got late/.test(r.out), "input-roundtrip", show(r));
    const jobId = randomUUID();
    const channel = `room:${ROOM}:execution:${jobId}`;
    const sub = redis.duplicate();
    let out = "";
    let end = null;
    sub.on("message", (_c, raw) => { const m = JSON.parse(raw); if (m.type === "stdout") out += m.data; if (m.type === "end") end = m; });
    await sub.subscribe(channel);
    await queue.add("run", { roomId: ROOM, language: "python", code: "print('after', input())\n", userId: OWNER, interactive: true, skipReady: true },
      { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true });
    await sleep(7000);
    await redis.multi().rpush(`execution:stdin:${jobId}`, JSON.stringify({ userId: OWNER, type: "stdin", data: "7s\n" }))
      .publish(`${channel}:stdin`, "1").exec();
    for (let i = 0; i < 300 && !end; i++) await sleep(100);
    sub.disconnect();
    record(end?.code === 0 && /after 7s/.test(out), "waiting-is-not-cpu-time", JSON.stringify({ out, end }));
  } catch (e) { record(false, "waiting-is-not-cpu-time", e.message); }

  // 6. A busy loop is still stopped: CPU-time limit (RLIMIT_CPU), reported as a timeout.
  try {
    const r = await session("python", "while True:\n    pass\n", [], { timeoutMs: 90000 });
    record(r.end?.status === "timeout" && /CPU time limit/.test(r.out), "cpu-limit-stops-busy-loop", show(r));
  } catch (e) { record(false, "cpu-limit-stops-busy-loop", e.message); }

  await queue.close();
  let n = -1;
  for (let i = 0; i < 20 && n !== 0; i++) { n = await redis.zcard("admission:inflight"); if (n) await sleep(250); }
  redis.disconnect();
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL internal-script ${e.stack}`); process.exit(1); });
