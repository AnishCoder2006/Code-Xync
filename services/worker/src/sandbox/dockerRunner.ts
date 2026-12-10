import { spawn, execFile, ChildProcessWithoutNullStreams } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import os from "os";
import Redis from "ioredis";
import { SANDBOX_LIMITS } from "./limits";
import { hardeningArgs } from "./hardening";
import { warmPool } from "./warmPool";
import { runSpecFor } from "./languages";
import { prisma } from "../lib/prisma";
import { recordStages } from "../lib/tracing";

const execFileAsync = promisify(execFile);

export interface ExecutionResult {
  status: "passed" | "failed" | "timeout" | "killed" | "truncated";
  code: number | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  runTimeMs: number;
  stdoutTrunc: string;
  stderrTrunc: string;
  /** Container the job actually ran in (fresh: codesync-job-<id>; warm: codesync-warm-<uuid>). */
  containerName?: string;
  /** "warm" = pre-started single-use container (B7), "fresh" = new container for this job. */
  sandbox?: "warm" | "fresh";
}

/** Containers currently running a job (fresh or warm), for worker shutdown cleanup. */
export const runningContainers = new Set<string>();

export interface SnapshotOptions {
  files?: Record<string, string>;
  command?: string[];
  isSnapshot?: boolean;
  /** BullMQ timestamps for the Phase 6 B2 timing record (ms since epoch). */
  enqueuedAt?: number;
  pickedAt?: number;
  /** Program input (test case). Runs in a fresh container with stdin attached. */
  stdin?: string;
  /** Don't wait for the terminal's ready signal (no one is watching live: test-case batches). */
  skipReady?: boolean;
  /**
   * Interactive run (no input given up front): stdin stays open. The sync service appends
   * typed input to Redis list execution:stdin:<jobId> and notifies on channel
   * room:<roomId>:execution:<jobId>:stdin; the worker drains the list in order. Only entries
   * from ownerId (the user who started the run) are used.
   */
  interactive?: boolean;
  ownerId?: string;
}

/**
 * Phase 6 B2: per-job timing, written to Redis hash execution:timing:<jobId> (TTL 1h).
 *   enqueuedAt   BullMQ job.timestamp (API called queue.add)
 *   pickedAt     BullMQ job.processedOn (a worker slot took the job)
 *   readyAt      interactive jobs: terminal "ready" signal received (or 5s wait expired)
 *   dockerSpawnAt  `docker run` spawned (container start begins)
 *   programStartAt fresh containers: the start marker arrived, i.e. the program was exec'd
 *   firstOutputAt  first byte on the container's stdout/stderr
 *   exitAt       docker run process exited
 * Measurement only: no sandbox flag or limit depends on it.
 */
/**
 * The run limit (timeoutMs) is for the PROGRAM, so its clock must not include container
 * start (measured 0.5-5 s under CPU contention, which used to turn 2 s programs into
 * timeouts). Fresh containers therefore start through this wrapper: it writes START_MARKER
 * to stderr and then exec's the real entrypoint (same PID, same stdin/limits). The worker
 * strips the marker and starts the program clock when it arrives; until then only the
 * separate SANDBOX_START_TIMEOUT_MS budget applies. Warm containers are already running,
 * so their clock starts when the job claims one.
 */
export const START_MARKER = "\u001eCODESYNC-START\u001e";
const START_WRAPPER = `printf '\\036CODESYNC-START\\036' >&2; exec "$0" "$@"`;
const START_TIMEOUT_MS = () => Number(process.env.SANDBOX_START_TIMEOUT_MS || 20000);
/**
 * Interactive runs wait for a person, so wall-clock time is not the program's cost. They
 * get the language's run limit as CPU time (RLIMIT_CPU via `ulimit -t`, enforced by the
 * kernel: SIGXCPU, exit 152) and a separate wall-clock cap for the whole session.
 */
const INTERACTIVE_WALL_MS = () => Number(process.env.SANDBOX_INTERACTIVE_TIMEOUT_MS || 120000);
const MAX_INTERACTIVE_INPUT_BYTES = 64 * 1024;
const SIGXCPU_EXIT = 128 + 24;
const wrapEntry = (entry: string, image: string, args: string[], cpuSeconds?: number) => [
  "--entrypoint", "/bin/sh", image, "-c",
  // Soft limit = the budget (SIGXCPU, exit 152); hard limit 1 s later (SIGKILL) in case the
  // program ignores SIGXCPU. Soft first: a hard limit below the current soft one is EINVAL.
  // No `exec` here: the program must not be PID 1, because the kernel does not deliver
  // default-action signals (SIGXCPU) to a namespace's init; the shell stays PID 1 and
  // returns the program's status (128 + signal when it was killed by one).
  cpuSeconds
    ? START_WRAPPER.replace('; exec "$0" "$@"', `; ulimit -St ${cpuSeconds}; ulimit -Ht ${cpuSeconds + 1}; "$0" "$@"`)
    : START_WRAPPER,
  entry, ...args,
];

const writeTiming = async (redis: Redis, jobId: string, t: Record<string, number | string | undefined>) => {
  try {
    const flat: string[] = [];
    for (const [k, v] of Object.entries(t)) if (v !== undefined) flat.push(k, String(v));
    if (flat.length) {
      await redis.hset(`execution:timing:${jobId}`, ...flat);
      await redis.expire(`execution:timing:${jobId}`, 3600);
    }
  } catch {
    /* timing is best-effort */
  }
};

export const runInDocker = async (
  jobId: string,
  roomId: string,
  code: string,
  language: string,
  redis: Redis,
  snapshotOptions?: SnapshotOptions
): Promise<ExecutionResult> => {
  // Reassigned to the warm container's name when the job claims one from the pool.
  let containerName = `codesync-job-${jobId}`;
  const channel = `room:${roomId}:execution:${jobId}`;
  const readyKey = `execution:ready:${jobId}`;
  const startedKey = `execution:started:${jobId}`;

  // Clean up any leftover container before starting (e.g. from crash or retry)
  try {
    await execFileAsync("docker", ["rm", "-f", containerName]);
  } catch {
    // Ignore error if container doesn't exist
  }

  const spec = runSpecFor(language);
  if (!spec) {
    // The API validates languages before enqueueing; this only guards direct queue use.
    const msg = `Running ${language} code is not supported.
`;
    await redis.publish(channel, JSON.stringify({ type: "stderr", data: msg }));
    await redis.publish(channel, JSON.stringify({ type: "end", status: "failed", code: 1 }));
    return { status: "failed", code: 1, exitCode: 1, stdout: "", stderr: msg, runTimeMs: 0, stdoutTrunc: "", stderrTrunc: msg };
  }
  const timeoutMs = spec.timeoutMs ?? SANDBOX_LIMITS.timeoutMs;

  // Set up temp directory. The path is handed to `docker run -v`, which the Docker
  // daemon resolves on the HOST. When the worker itself runs in a container (prod
  // compose), SANDBOX_TMP_DIR must be a host directory bind-mounted into the worker at
  // the same path, so the worker's path and the daemon's path are the same file.
  const tmpBase = process.env.SANDBOX_TMP_DIR || os.tmpdir();
  await fs.mkdir(tmpBase, { recursive: true });
  const tmpDir = await fs.mkdtemp(path.join(tmpBase, `job-${jobId}-`));
  // mkdtemp creates 0700 owned by the worker's user; the sandbox runs as uid 10001
  // (limits.ts) and must be able to read the mounted files on a Linux host.
  await fs.chmod(tmpDir, 0o755);
  const isSnapshot = !!(snapshotOptions?.isSnapshot || snapshotOptions?.files);

  if (isSnapshot && snapshotOptions?.files) {
    for (const [relPath, content] of Object.entries(snapshotOptions.files)) {
      const fullPath = path.join(tmpDir, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true, mode: 0o755 });
      await fs.writeFile(fullPath, content, { mode: 0o644 });
    }
  } else {
    await fs.writeFile(path.join(tmpDir, spec.file), code, { mode: 0o644 });
  }

  let timeoutTimer: NodeJS.Timeout | null = null;
  let stdinSub: Redis | null = null; // interactive runs: subscription to typed input
  const timing: Record<string, number | string | undefined> = {
    enqueuedAt: snapshotOptions?.enqueuedAt,
    pickedAt: snapshotOptions?.pickedAt,
    language,
  };

  try {
    // Only wait for ready signal on interactive jobs (skip for snapshot / AI jobs)
    if (!isSnapshot && !snapshotOptions?.skipReady) {
      // BLPOP on a DEDICATED short-lived connection. `redis` here is the worker's
      // BullMQ connection; blocking it for up to 5 s delayed BullMQ's lock renewal
      // (lockDuration 10 s), so jobs were marked stalled, re-run while still running,
      // and failed (Phase 6 B2: 115 of 118 failed jobs, see
      // benchmarks/results/evidence/b2-before-stall-fix/stall-analysis.json).
      const blocking = redis.duplicate();
      let readyResult: [string, string] | null;
      try {
        readyResult = await blocking.blpop(readyKey, 5);
      } finally {
        blocking.disconnect();
      }
      if (!readyResult) {
        console.warn(`[worker] job ${jobId}: no ready signal in 5s, proceeding anyway`);
      }
      timing.readyAt = Date.now();
      timing.readySignal = readyResult ? "received" : "timeout";
    }

    // Idempotency check: only publish "start" if this job hasn't already started
    const alreadyStarted = await redis.get(startedKey);
    if (!alreadyStarted) {
      await redis.set(startedKey, "1", "EX", 300);
      await redis.publish(channel, JSON.stringify({ type: "start", jobId }));
    }

    // Update ExecutionLog status to "running" in DB
    await prisma.executionLog
      .updateMany({
        where: { jobId },
        data: { status: "running" },
      })
      .catch((e) => console.warn(`[worker] Failed to set status running for job ${jobId}:`, e));

    const image = spec.image;

    // Program input: the warm pool already uses stdin to hand over the program, so a run
    // with input always takes a fresh container with stdin attached (-i).
    const stdin = isSnapshot ? undefined : snapshotOptions?.stdin;
    const interactive = !isSnapshot && stdin === undefined && !!snapshotOptions?.interactive;
    const cpuSeconds = interactive ? Math.ceil(timeoutMs / 1000) : undefined;

    // Docker run flags constructed from SANDBOX_LIMITS (hardening.ts: shared with the warm pool).
    // Interactive runs: unbuffered Python output and line-by-line C/C++ output (run-cpp/run-c
    // read CODESYNC_INTERACTIVE), so a prompt shows up before the program waits for input.
    const dockerArgs = [
      "run",
      ...(stdin !== undefined || interactive ? ["-i"] : []),
      "--name", containerName, "--rm",
      ...hardeningArgs({ memoryMb: spec.memoryMb, execTmpfsMb: spec.execTmpfsMb }),
      ...(interactive ? ["-e", "PYTHONUNBUFFERED=1", "-e", "CODESYNC_INTERACTIVE=1"] : []),
    ];

    // B7: interactive single-file node/python jobs may take a pre-started, single-use
    // container from the warm pool (same hardening flags); the program is piped over stdin.
    // Snapshot (AI test) and bash jobs always use a fresh container.
    const warm =
      !isSnapshot && stdin === undefined && !interactive && (image === "codesync-sandbox-python" || image === "codesync-sandbox-node")
        ? warmPool.claim(image === "codesync-sandbox-python" ? "python" : "javascript")
        : null;
    if (warm) containerName = warm.name;
    timing.sandbox = warm ? "warm" : "fresh";

    if (isSnapshot) {
      dockerArgs.push("-v", `${tmpDir}:/app:ro`);
      dockerArgs.push("-w", "/app");

      const cmd = snapshotOptions?.command && snapshotOptions.command.length > 0
        ? snapshotOptions.command
        : [...spec.argv, spec.file];
      // A command that starts with this language's interpreter runs as given; anything
      // else (e.g. ["script.sh"]) is passed to the default interpreter as arguments.
      const [entry, ...args] = spec.runners.includes(cmd[0]) ? cmd : [...spec.argv, ...cmd];
      dockerArgs.push(...wrapEntry(entry, image, args));
    } else {
      const filePath = path.join(tmpDir, spec.file);
      dockerArgs.push("-v", `${filePath}:/app/${spec.file}:ro`);
      const [entry, ...args] = spec.argv;
      dockerArgs.push(...wrapEntry(entry, image, [...args, `/app/${spec.file}`], cpuSeconds));
    }

    return await new Promise<ExecutionResult>((resolve, reject) => {
      let isDone = false;
      let isTimedOut = false;
      let isTruncated = false;
      let totalBytesStreamed = 0;
      let stdoutAccum = "";
      let stderrAccum = "";
      const maxDbChars = SANDBOX_LIMITS.maxDbLogChars;

      const startTime = Date.now();
      timing.dockerSpawnAt = startTime; // warm: the moment the job claimed its container
      // Warm containers are spawned with stdio "pipe" too, so the streams always exist.
      const child = (warm ? warm.child : spawn("docker", dockerArgs)) as ChildProcessWithoutNullStreams;
      runningContainers.add(containerName);
      // Warm: hand the program over once every listener below is attached (same tick).
      if (warm) setImmediate(() => warm.child.stdin?.end(code));
      else if (stdin !== undefined) {
        // A program that exits without reading all its input closes the pipe: not an error.
        child.stdin?.on("error", () => {});
        child.stdin?.end(stdin);
      } else if (interactive) {
        child.stdin?.on("error", () => {});
        // Typed input: entries {userId, clientId, type: "stdin"|"eof", data} in the run's
        // list. Each accepted line is written to the program and echoed on the output channel,
        // so everyone watching the room's terminal sees it (the typist's own terminal skips
        // its own echo by clientId). Drained on every notification and once after subscribing,
        // so input typed before this point is not lost.
        let inputBytes = 0;
        const listKey = `execution:stdin:${jobId}`;
        let draining = false;
        let again = false;
        const drain = async () => {
          if (draining) { again = true; return; }
          draining = true;
          try {
            do {
              again = false;
              for (;;) {
                const raw = await redis.lpop(listKey);
                if (raw === null) break;
                handleInput(raw);
              }
            } while (again);
          } catch { /* Redis hiccup: the next notification retries */ } finally {
            draining = false;
          }
        };
        const handleInput = (raw: string) => {
          if (isDone || !child.stdin || child.stdin.writableEnded) return;
          let m: { userId?: string; clientId?: string; type?: string; data?: string };
          try { m = JSON.parse(raw); } catch { return; }
          if (!snapshotOptions?.ownerId || m.userId !== snapshotOptions.ownerId) return;
          if (m.type === "eof") {
            child.stdin.end();
            void redis.publish(channel, JSON.stringify({ type: "input-eof", clientId: m.clientId }));
            return;
          }
          if (m.type !== "stdin" || typeof m.data !== "string" || !m.data) return;
          inputBytes += Buffer.byteLength(m.data);
          if (inputBytes > MAX_INTERACTIVE_INPUT_BYTES) {
            child.stdin.end();
            void redis.publish(channel, JSON.stringify({ type: "stderr", data: `\n[Input limit of ${MAX_INTERACTIVE_INPUT_BYTES / 1024} KB reached; input closed]\n` }));
            return;
          }
          child.stdin.write(m.data);
          void redis.publish(channel, JSON.stringify({ type: "input", data: m.data, clientId: m.clientId }));
        };
        stdinSub = redis.duplicate();
        stdinSub.on("error", () => {});
        stdinSub.on("message", () => void drain());
        void stdinSub.subscribe(`${channel}:stdin`).then(() => drain()).catch(() => {});
      }
      const markFirstOutput = () => {
        if (timing.firstOutputAt === undefined) timing.firstOutputAt = Date.now();
      };
      child.stdout?.once("data", markFirstOutput);
      child.stderr?.once("data", markFirstOutput);
      child.once("close", () => {
        timing.exitAt = Date.now();
      });

      child.on("error", (err) => {
        if (isDone) return;
        isDone = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        reject(err);
      });

      // ── Hard timeouts: container start (START_TIMEOUT_MS), then the program (timeoutMs) ──
      let programStarted = !!warm;
      const onTimeout = async () => {
        if (isDone) return;
        isTimedOut = true;
        isDone = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }

        // Force-kill container immediately
        execFile("docker", ["rm", "-f", containerName], () => {});
        child.kill("SIGKILL");

        const timeoutMsg = !programStarted
          ? `\nSandbox did not start within ${START_TIMEOUT_MS() / 1000}s (server busy); try again.\n`
          : interactive
          ? `\nStopped: interactive runs end after ${INTERACTIVE_WALL_MS() / 1000}s.\n`
          : `\nExecution timed out after ${timeoutMs / 1000}s.\n`;
        if (stderrAccum.length < maxDbChars) {
          stderrAccum += timeoutMsg.slice(0, maxDbChars - stderrAccum.length);
        }
        await redis.publish(channel, JSON.stringify({ type: "stderr", data: timeoutMsg }));
        await redis.publish(channel, JSON.stringify({ type: "end", status: "timeout", code: 124 }));

        const runTimeMs = Date.now() - startTime;
        await prisma.executionLog
          .updateMany({
            where: { jobId },
            data: {
              status: "timeout",
              runTimeMs,
              stdoutTrunc: stdoutAccum,
              stderrTrunc: stderrAccum,
            },
          })
          .catch((e) => console.warn(`[worker] DB update error on timeout for ${jobId}:`, e));

        const timeoutResult: ExecutionResult = {
          status: "timeout",
          code: 124,
          exitCode: 124,
          stdout: stdoutAccum,
          stderr: stderrAccum,
          runTimeMs,
          stdoutTrunc: stdoutAccum,
          stderrTrunc: stderrAccum,
          containerName,
          sandbox: warm ? "warm" : "fresh",
        };
        await redis.set(`execution:result:${jobId}`, JSON.stringify(timeoutResult), "EX", 300);
        resolve(timeoutResult);
      };
      timeoutTimer = setTimeout(onTimeout, warm ? timeoutMs : START_TIMEOUT_MS());
      const markProgramStart = () => {
        programStarted = true;
        timing.programStartAt = Date.now();
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (!isDone) timeoutTimer = setTimeout(onTimeout, interactive ? INTERACTIVE_WALL_MS() : timeoutMs);
      };
      // The marker is the wrapper's first write; buffer stderr until it is complete.
      let preStart: string | null = warm ? null : "";

      child.stdout.on("data", async (chunk: Buffer) => {
        if (isDone || isTruncated) return;
        totalBytesStreamed += chunk.length;

        if (totalBytesStreamed >= SANDBOX_LIMITS.maxOutputBytes) {
          isTruncated = true;
          // Stop publishing, send one output truncated message, kill container
          const truncMsg = "\n[Output truncated: exceeded 1MB limit]\n";
          if (stderrAccum.length < maxDbChars) {
            stderrAccum += truncMsg.slice(0, maxDbChars - stderrAccum.length);
          }
          await redis.publish(channel, JSON.stringify({ type: "stderr", data: truncMsg }));
          execFile("docker", ["rm", "-f", containerName], () => {});
          child.kill("SIGKILL");
          return;
        }

        const text = chunk.toString();
        if (stdoutAccum.length < maxDbChars) {
          stdoutAccum += text.slice(0, maxDbChars - stdoutAccum.length);
        }
        await redis.publish(channel, JSON.stringify({ type: "stdout", data: text }));
      });

      child.stderr.on("data", async (raw: Buffer) => {
        if (isDone || isTruncated) return;
        let chunk = raw;
        if (preStart !== null) {
          preStart += raw.toString("latin1");
          const at = preStart.indexOf(START_MARKER);
          if (at === -1) {
            if (preStart.length < START_MARKER.length) return; // marker still arriving
            chunk = Buffer.from(preStart, "latin1"); // no marker (e.g. docker error): pass through
          } else {
            markProgramStart();
            chunk = Buffer.from(preStart.slice(0, at) + preStart.slice(at + START_MARKER.length), "latin1");
          }
          preStart = null;
          if (!chunk.length) return;
        }
        totalBytesStreamed += chunk.length;

        if (totalBytesStreamed >= SANDBOX_LIMITS.maxOutputBytes) {
          isTruncated = true;
          const truncMsg = "\n[Output truncated: exceeded 1MB limit]\n";
          if (stderrAccum.length < maxDbChars) {
            stderrAccum += truncMsg.slice(0, maxDbChars - stderrAccum.length);
          }
          await redis.publish(channel, JSON.stringify({ type: "stderr", data: truncMsg }));
          execFile("docker", ["rm", "-f", containerName], () => {});
          child.kill("SIGKILL");
          return;
        }

        const text = chunk.toString();
        if (stderrAccum.length < maxDbChars) {
          stderrAccum += text.slice(0, maxDbChars - stderrAccum.length);
        }
        await redis.publish(channel, JSON.stringify({ type: "stderr", data: text }));
      });

      child.on("error", (err) => {
        if (isDone) return;
        isDone = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        reject(err);
      });

      child.on("close", async (code) => {
        if (isDone) return;
        if (code === 125) {
          // Docker daemon failure or unable to start container
          isDone = true;
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          reject(new Error(`Docker execution failed (code 125): ${stderrAccum || "Docker daemon unavailable"}`));
          return;
        }

        isDone = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }

        const runTimeMs = Date.now() - startTime;
        let finalStatus: "passed" | "failed" | "timeout" | "killed" | "truncated" = "failed";

        if (isTimedOut) {
          finalStatus = "timeout";
        } else if (isTruncated) {
          finalStatus = "truncated";
        } else if (code === SIGXCPU_EXIT && interactive) {
          finalStatus = "timeout";
          const cpuMsg = `\nStopped: CPU time limit (${cpuSeconds}s) exceeded.\n`;
          if (stderrAccum.length < maxDbChars) stderrAccum += cpuMsg.slice(0, maxDbChars - stderrAccum.length);
          await redis.publish(channel, JSON.stringify({ type: "stderr", data: cpuMsg }));
        } else if (code === 137) {
          // Exit code 137 indicates OOM killer
          finalStatus = "killed";
          const oomMsg = "\nProcess killed: memory limit exceeded (OOM).\n";
          if (stderrAccum.length < maxDbChars) {
            stderrAccum += oomMsg.slice(0, maxDbChars - stderrAccum.length);
          }
          await redis.publish(channel, JSON.stringify({ type: "stderr", data: oomMsg }));
        } else if (stderrAccum.includes("Resource temporarily unavailable")) {
          finalStatus = "failed";
        } else if (code === 0) {
          finalStatus = "passed";
        } else {
          finalStatus = "failed";
        }

        await redis.publish(channel, JSON.stringify({ type: "end", status: finalStatus, code }));

        await prisma.executionLog
          .updateMany({
            where: { jobId },
            data: {
              status: finalStatus,
              runTimeMs,
              stdoutTrunc: stdoutAccum,
              stderrTrunc: stderrAccum,
            },
          })
          .catch((e) => console.warn(`[worker] DB update error on close for ${jobId}:`, e));

        const executionResult: ExecutionResult = {
          status: finalStatus,
          code,
          exitCode: code,
          stdout: stdoutAccum,
          stderr: stderrAccum,
          runTimeMs,
          stdoutTrunc: stdoutAccum,
          stderrTrunc: stderrAccum,
          containerName,
          sandbox: warm ? "warm" : "fresh",
        };
        await redis.set(`execution:result:${jobId}`, JSON.stringify(executionResult), "EX", 300);
        resolve(executionResult);
      });
    });
  } finally {
    (stdinSub as Redis | null)?.disconnect(); // assigned inside the Promise callback
    if (snapshotOptions?.interactive) await redis.del(`execution:stdin:${jobId}`).catch(() => 0);
    await writeTiming(redis, jobId, timing);
    recordStages(timing);
    // Timer and container + temp dir cleanup happens in finally block in all exit paths
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    try {
      await execFileAsync("docker", ["rm", "-f", containerName]).catch(() => {});
      runningContainers.delete(containerName);
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      console.error("[worker] cleanup error in finally block:", e);
    }
  }
};
