/**
 * Checks the sync service's half of interactive input (terminal mode). Runs inside a
 * throwaway sync container next to a sync node started with NODE_ENV=test on port 4099
 * (test tokens), sharing the stack's Redis and Postgres:
 *
 *   docker compose ... run --rm --no-deps -e NODE_ENV=test -e SYNC_PORT=4099 -e NODE_ID=itest \
 *     sync1 sh -c 'node dist/index.js >/tmp/sync.log 2>&1 & sleep 5; node -' < scripts/sync-input-check.js
 *
 * An EDITOR's typed input must be appended to execution:stdin:<job> with their userId
 * (taken from the verified token, not from the message) and announced on the run's stdin
 * channel; a VIEWER's input and oversized messages must be dropped.
 */
const { WebSocket } = require("ws");
const Redis = require("ioredis");
const { prisma } = require(process.cwd() + "/dist/lib/prisma");

const tag = Date.now();
const ROOM = `itest-room-${tag}`;
const EDITOR = `itest-editor-${tag}`;
const VIEWER = `itest-viewer-${tag}`;
const JOB = `itest-job-${tag}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const record = (ok, name, detail) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};

function open(user) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:4099/${ROOM}?token=test-token-${user}&roomId=${ROOM}&mode=terminal&jobId=${JOB}`);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

async function main() {
  await prisma.user.createMany({ data: [EDITOR, VIEWER].map((id) => ({ id, email: `${id}@itest.local`, name: id })) });
  await prisma.room.create({
    data: {
      id: ROOM, title: ROOM, ownerId: EDITOR, defaultLang: "python",
      members: { create: [{ userId: EDITOR, role: "OWNER" }, { userId: VIEWER, role: "VIEWER" }] },
    },
  });
  const redis = new Redis(process.env.REDIS_URL);
  const sub = new Redis(process.env.REDIS_URL);
  let notifications = 0;
  sub.on("message", () => notifications++);
  await sub.subscribe(`room:${ROOM}:execution:${JOB}:stdin`);

  try {
    const editor = await open(EDITOR);
    const viewer = await open(VIEWER);
    editor.send(JSON.stringify({ type: "stdin", data: "hello\n", clientId: "c-editor", userId: "spoofed-user" }));
    viewer.send(JSON.stringify({ type: "stdin", data: "viewer-input\n", clientId: "c-viewer" }));
    editor.send(JSON.stringify({ type: "stdin", data: "x".repeat(5000), clientId: "c-editor" }));
    editor.send("not json");
    editor.send(JSON.stringify({ type: "eof", clientId: "c-editor" }));
    await sleep(1000);

    const list = (await redis.lrange(`execution:stdin:${JOB}`, 0, -1)).map((s) => JSON.parse(s));
    const ttl = await redis.ttl(`execution:stdin:${JOB}`);
    record(
      list.length === 2 && list[0].type === "stdin" && list[0].data === "hello\n" && list[1].type === "eof",
      "editor-input-queued-in-order", JSON.stringify(list),
    );
    record(list.every((e) => e.userId === EDITOR), "userId-from-token-not-message", JSON.stringify(list.map((e) => e.userId)));
    record(!list.some((e) => e.data === "viewer-input\n"), "viewer-input-dropped", `entries=${list.length}`);
    record(!list.some((e) => typeof e.data === "string" && e.data.length > 4096), "oversized-dropped", `entries=${list.length}`);
    record(notifications === 2, "worker-notified-per-entry", `notifications=${notifications}`);
    record(ttl > 0 && ttl <= 600, "input-list-expires", `ttl=${ttl}`);
    editor.close();
    viewer.close();
  } catch (e) {
    record(false, "terminal-connect", e.message);
  } finally {
    await redis.del(`execution:stdin:${JOB}`);
    await prisma.roomMember.deleteMany({ where: { roomId: ROOM } });
    await prisma.projectFile.deleteMany({ where: { roomId: ROOM } });
    await prisma.room.delete({ where: { id: ROOM } });
    await prisma.user.deleteMany({ where: { id: { in: [EDITOR, VIEWER] } } });
    sub.disconnect();
    redis.disconnect();
  }
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL script ${e.stack}`); process.exit(1); });
