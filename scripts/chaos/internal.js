/**
 * In-network half of the chaos drill (scripts/chaos.sh -> scripts/chaos/drill.ts). Piped
 * into the api container (`docker compose exec -T api node - <mode> ...`), so it has the
 * API's env, Prisma client and admission code. Prints one JSON line on stdout.
 *
 *   seed <roomId> <userA> <userB>   create two users and a room they both edit
 *   jobs <n>                        admit + enqueue n runs exactly like POST /execution
 *                                   (lease + attempts:2), print SUBMITTED, wait for results
 *   text <roomId>                   the room's text as held by sync1 and by sync2
 *   inflight                        open admission leases
 *   cleanup <roomId> <userA> <userB>
 */
const { randomUUID } = require("crypto");
const [, , mode, ...args] = process.argv;
const SECRET = process.env.INTERNAL_API_SECRET;
// Write and wait for the flush: process.exit() right after console.log truncates piped stdout.
const out = (o) => new Promise((r) => process.stdout.write(JSON.stringify(o) + "\n", r));

async function main() {
  if (mode === "seed" || mode === "cleanup") {
    const { prisma } = require("/repo/services/api/dist/lib/prisma");
    const [roomId, a, b] = args;
    if (mode === "seed") {
      await prisma.user.createMany({
        data: [a, b].map((id) => ({ id, email: `${id}@chaos.local`, name: id })),
        skipDuplicates: true,
      });
      await prisma.room.create({
        data: {
          id: roomId, title: roomId, ownerId: a, defaultLang: "plaintext",
          members: { create: [{ userId: a, role: "OWNER" }, { userId: b, role: "EDITOR" }] },
        },
      });
    } else {
      await prisma.projectFile.deleteMany({ where: { roomId } });
      await prisma.roomMember.deleteMany({ where: { roomId } });
      await prisma.room.deleteMany({ where: { id: roomId } });
      await prisma.user.deleteMany({ where: { id: { in: [a, b] } } });
    }
    await prisma.$disconnect();
    return out({ ok: true });
  }

  if (mode === "text") {
    const get = (node) =>
      fetch(`http://${node}:4001/room/${args[0]}/text`, { headers: { "x-internal-secret": SECRET } })
        .then((r) => r.json()).then((j) => j.content).catch((e) => `ERR ${e.message}`);
    const digest = (t) => ({ len: t.length, sha: require("crypto").createHash("sha256").update(t).digest("hex") });
    const [s1, s2] = await Promise.all([get("sync1"), get("sync2")]);
    return out({ sync1: digest(s1), sync2: digest(s2) });
  }

  const Redis = require("ioredis");
  const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
  if (mode === "inflight") {
    await out({ inflight: await redis.zcard("admission:inflight") });
    return redis.disconnect();
  }

  if (mode === "jobs") {
    const { Queue } = require("bullmq");
    const { admit, userRateKey } = require("/repo/services/api/dist/lib/admission");
    const queue = new Queue("code_execution", { connection: redis });
    const n = Number(args[0] || 3);
    // Runs ~2.5 s: long enough to kill the worker mid-program, short enough to fit the
    // 5 s run limit (which also counts container start) on the retry.
    const code = "import time\nfor i in range(5):\n    time.sleep(0.5)\nprint('chaos-run-ok')\n";
    const jobs = [];
    for (let i = 0; i < n; i++) {
      const jobId = randomUUID();
      const a = await admit(redis, { rateKey: userRateKey(`chaos-jobs-${i}`), limit: 10, jobIds: [jobId] });
      if (!a.ok) { jobs.push({ jobId, admitted: false, reason: a.reason }); continue; }
      await queue.add("run", { roomId: "chaos-drill", language: "python", code, batch: true },
        { jobId, attempts: 2, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: { age: 3600 }, removeOnFail: { age: 3600 } });
      jobs.push({ jobId, admitted: true, t0: Date.now() });
    }
    console.error("SUBMITTED"); // stderr: the drill waits for this marker, stdout stays one JSON line
    // Results are due 60 s after the drill restarts the worker (it sets chaos:worker-restarted).
    await redis.del("chaos:worker-restarted");
    const deadline = async () => {
      const r = Number(await redis.get("chaos:worker-restarted"));
      return r ? r + 60000 : Infinity;
    };
    const hardStop = Date.now() + 180000;
    for (const j of jobs.filter((x) => x.admitted)) {
      let raw = null;
      while (!raw && Date.now() < Math.min(hardStop, await deadline())) {
        raw = await redis.get(`execution:result:${j.jobId}`);
        if (!raw) await new Promise((r) => setTimeout(r, 200));
      }
      const job = await queue.getJob(j.jobId);
      const res = raw ? JSON.parse(raw) : null;
      const t = await redis.hgetall(`execution:timing:${j.jobId}`);
      const startEnd = Number(t.programStartAt || t.firstOutputAt);
      Object.assign(j, {
        status: res ? res.status : "no-result",
        stdoutOk: !!res && String(res.stdout).includes("chaos-run-ok"),
        attemptsMade: job ? job.attemptsMade : null,
        doneMs: res ? Date.now() - j.t0 : null,
        containerStartMs: t.dockerSpawnAt && startEnd ? startEnd - Number(t.dockerSpawnAt) : null,
      });
    }
    let inflight = -1;
    for (let i = 0; i < 40 && inflight !== 0; i++) {
      inflight = await redis.zcard("admission:inflight");
      if (inflight !== 0) await new Promise((r) => setTimeout(r, 250));
    }
    await queue.close();
    redis.disconnect();
    return out({ jobs, inflightAfter: inflight });
  }
  throw new Error(`unknown mode ${mode}`);
}

main().then(() => process.exit(0)).catch((e) => out({ error: e.message }).then(() => process.exit(1)));
