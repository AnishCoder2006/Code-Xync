/**
 * The ONE place the sandbox `docker run` hardening flags are built. Both the fresh
 * per-job container path (dockerRunner.ts) and the warm pool (warmPool.ts) use this
 * function, so the two paths cannot drift apart. Values come from limits.ts.
 *
 * Per-language overrides (languages.ts RunSpec) can only ADD one exec-able scratch mount
 * for compiled languages and change the memory cap; every other flag is fixed.
 */
import { SANDBOX_LIMITS } from "./limits";

export interface HardeningOverrides {
  /** Memory cap for this language (default SANDBOX_LIMITS.memoryMb). */
  memoryMb?: number;
  /**
   * Compiled languages (C/C++): size of an exec-able tmpfs at /build for the compiler
   * output. /tmp stays noexec; this mount is nosuid and size-capped.
   */
  execTmpfsMb?: number;
}

export function hardeningArgs(o: HardeningOverrides = {}): string[] {
  const memoryMb = o.memoryMb ?? SANDBOX_LIMITS.memoryMb;
  return [
    "--network", "none",
    "--read-only",
    "--tmpfs", `/tmp:rw,size=${SANDBOX_LIMITS.tmpfsSizeMb}m,noexec,nosuid`,
    ...(o.execTmpfsMb
      ? ["--tmpfs", `/build:rw,size=${o.execTmpfsMb}m,exec,nosuid,uid=${SANDBOX_LIMITS.user.split(":")[0]},mode=0700`]
      : []),
    "--user", SANDBOX_LIMITS.user,
    "--cap-drop", SANDBOX_LIMITS.capDrop,
    "--security-opt", SANDBOX_LIMITS.securityOpt,
    "--memory", `${memoryMb}m`,
    "--memory-swap", `${memoryMb}m`,
    "--cpus", `${SANDBOX_LIMITS.cpus}`,
    "--pids-limit", `${SANDBOX_LIMITS.pidsLimit}`,
  ];
}
