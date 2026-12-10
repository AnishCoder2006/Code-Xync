/**
 * Day 2a: admission control must be ATOMIC under concurrency.
 *
 * Before: the rate limiter (check in one MULTI, add in another) and the queue cap
 * (getJobCounts, then queue.add) were check-then-act races. Phase 6 B2 measured 92-100
 * of 100 concurrent submissions accepted with MAX_QUEUE_LENGTH=50.
 *
 * Runs the real execution router in-process (NODE_ENV=test auth keeps the user the harness
 * attaches) against an ISOLATED Redis database (db 7, flushed per scenario) and the dev
 * Postgres. No worker runs, so admitted jobs stay in flight and counts are deterministic.
 *
 *   NODE_ENV=test npx tsx tests/test-admission-atomic.ts            (exit 0 = all PASS)
 *   ... --json benchmarks/results/admission-<label>.json           (write the numbers)
 *
 * Needs: docker compose -f infra/docker/docker-compose.yml up -d (Postgres :5432, Redis :6380).
 */
process.env.NODE_ENV = "test";
process.env.REDIS_URL = process.env.ADMISSION_TEST_REDIS || "redis://localhost:6380/7";
process.env.MAX_QUEUE_LENGTH = "50";
process.env.EXECUTION_RATE_PER_MIN = "10";
process.env.ADMISSION_LEASE_MS = "3000"; // short leases so the expiry scenario runs quickly

import express from "express";
import Redis from "ioredis";
import fs from "fs";
import { randomUUID } from "crypto";

const CAP = 50;
const RATE = 10;
const results: { name: string; ok: boolean; detail: Record<string, unknown> }[] = [];
const check = (name: string, ok: boolean, detail: Record<string, unknown>) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(detail)}`);
};
const tally = (codes: number[]) => codes.reduce<Record<string, number>>((m, c) => ((m[c] = (m[c] ?? 0) + 1), m), {});

async function main() {
  // Imported after env is set: these modules read REDIS_URL / limits at load time.
  const { default: executionRouter, executionQueue } = await import("../services/api/src/routes/execution");
  const { prisma } = await import("../services/api/src/lib/prisma");
  const admission = await import("../services/api/src/lib/admission").catch(() => null); // absent before the fix
  const redis = new Redis(process.env.REDIS_URL!);

  const tag = randomUUID().slice(0, 8);
  const users = Array.from({ length: 220 }, (_, i) => `adm-${tag}-${i}`);
  const roomId = `adm-room-${tag}`;
  await prisma.user.createMany({ data: users.map((id) => ({ id, name: id })) });
  await prisma.room.create({
    data: { id: roomId, title: "admission test", ownerId: users[0], members: { create: users.map((userId) => ({ userId, role: "EDITOR" as const })) } },
  });

  const app = express();
  app.use(express.json());
  app.use(async (req, _res, next) => {
    const id = req.get("x-test-user");
    if (id) req.user = (await prisma.user.findUnique({ where: { id } })) as any;
    next();
  });
  app.use("/execution", executionRouter);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}/execution`;

  const run = (user: string) =>
    fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": user },
      body: JSON.stringify({ roomId, code: "print(1)", language: "python" }),
    }).then((r) => r.status);
  const reset = async () => {
    await executionQueue.obliterate({ force: true }).catch(() => {});
    await redis.flushdb();
  };

  try {
    // 1. Queue cap: 200 simultaneous runs from 200 different users (no rate limit involved).
    for (let round = 1; round <= 3; round++) {
      await reset();
      const codes = await Promise.all(users.slice(0, 200).map(run));
      const t = tally(codes);
      check(`queue cap exact under 200 concurrent (round ${round})`, (t["200"] ?? 0) === CAP && (t["503"] ?? 0) === 200 - CAP, { accepted: t["200"] ?? 0, http503: t["503"] ?? 0, other: codes.filter((c) => c !== 200 && c !== 503).length, cap: CAP });
    }

    // 2. Rate limit: 50 simultaneous runs from ONE user.
    for (let round = 1; round <= 3; round++) {
      await reset();
      const codes = await Promise.all(Array.from({ length: 50 }, () => run(users[200 + round])));
      const t = tally(codes);
      check(`rate limit exact under 50 concurrent from one user (round ${round})`, (t["200"] ?? 0) === RATE && (t["429"] ?? 0) === 50 - RATE, { accepted: t["200"] ?? 0, http429: t["429"] ?? 0, limit: RATE });
    }

    if (admission) {
      // 3. Releasing leases (what the worker does when a job finishes) frees exactly that capacity.
      await reset();
      await Promise.all(users.slice(0, 60).map(run));
      const inflight = await redis.zrange(admission.INFLIGHT_KEY, 0, -1);
      await admission.releaseAdmission(redis, inflight.slice(0, 10));
      const codes = await Promise.all(users.slice(100, 140).map(run));
      check("released leases free exactly that capacity", tally(codes)["200"] === 10, { inflightBefore: inflight.length, released: 10, acceptedAfter: tally(codes)["200"] ?? 0 });

      // 4. A crashed worker never releases: leases expire (ADMISSION_LEASE_MS) and capacity returns.
      await new Promise((r) => setTimeout(r, 3300));
      const after = await Promise.all(users.slice(140, 200).map(run));
      check("expired leases return capacity (crashed worker)", tally(after)["200"] === CAP, { acceptedAfterExpiry: tally(after)["200"] ?? 0, cap: CAP });
    } else {
      console.log("SKIP lease scenarios: services/api/src/lib/admission.ts not present (pre-fix run)");
    }
  } finally {
    server.close();
    await reset();
    await prisma.executionLog.deleteMany({ where: { roomId } });
    await prisma.roomMember.deleteMany({ where: { roomId } });
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await executionQueue.close();
    redis.disconnect();
  }

  const jsonIdx = process.argv.indexOf("--json");
  if (jsonIdx > 0) {
    fs.writeFileSync(process.argv[jsonIdx + 1], JSON.stringify({ when: new Date().toISOString(), cap: CAP, rateLimitPerMin: RATE, results }, null, 2) + "\n");
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`--- ${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
