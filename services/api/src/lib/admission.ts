/**
 * Atomic admission control for code execution (Day 2a).
 *
 * The old path had two check-then-act races, both measured:
 *   - rate limit: ZCARD in one MULTI, ZADD in another -> 11-19 of 50 concurrent calls passed a 10/min limit
 *   - queue cap:  getJobCounts(), then queue.add()     -> 192-200 of 200 passed a cap of 50
 * Concurrent requests all read the same "not full yet" state before any of them wrote.
 *
 * Here ONE Lua script does check + reserve for both, and Redis runs a script atomically, so
 * no other command can interleave. Capacity is tracked as LEASES, not as a counter:
 *   ZSET admission:inflight   member = jobId, score = lease expiry (ms, Redis clock)
 * The worker removes a job's lease when the job reaches a final state. If a worker dies
 * and never does, the lease EXPIRES and the capacity returns by itself: a counter would
 * leak a slot forever on every crash.
 *
 * Time comes from Redis (TIME), not the API host, so several API replicas with skewed
 * clocks still agree on windows and expiries.
 */
import Redis from "ioredis";
import { createHash } from "crypto";

export const INFLIGHT_KEY = "admission:inflight";

/** Max jobs admitted and not yet finished (waiting + delayed + active). */
export const MAX_IN_FLIGHT = () => parseInt(process.env.MAX_QUEUE_LENGTH || "50", 10);
/**
 * Lease lifetime. Must cover queue wait + every attempt; a lease that expires while its job
 * still waits lets the cap be exceeded (soft), a lease that outlives a crashed worker blocks
 * that slot until it expires. 10 min: far above measured queue p95 (94.6 s, B2).
 */
export const LEASE_MS = () => parseInt(process.env.ADMISSION_LEASE_MS || "600000", 10);

// KEYS[1] rate-limit log (sliding window)   KEYS[2] in-flight leases
// ARGV[1] windowMs  ARGV[2] rate limit (0 = none)  ARGV[3] cap (0 = none)  ARGV[4] leaseMs
// ARGV[5..] job ids to admit (all or nothing)
// Returns {"ok", 0} | {"rate_limited", retryAfterMs} | {"busy", inFlight}
const SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local cap = tonumber(ARGV[3])
local lease = tonumber(ARGV[4])
local n = #ARGV - 4

if limit > 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
  if redis.call('ZCARD', KEYS[1]) >= limit then
    local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    local retry = window
    if oldest[2] then retry = tonumber(oldest[2]) + window - now end
    return {'rate_limited', retry}
  end
end

if cap > 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
  local inflight = redis.call('ZCARD', KEYS[2])
  if inflight + n > cap then
    return {'busy', inflight}
  end
end

for i = 5, #ARGV do
  redis.call('ZADD', KEYS[2], now + lease, ARGV[i])
end
if limit > 0 then
  -- One request = one unit of rate limit, also for a batch. Only charged when admitted.
  redis.call('ZADD', KEYS[1], now, ARGV[5])
  redis.call('PEXPIRE', KEYS[1], window * 2)
end
return {'ok', 0}
`;

export type Admission =
  | { ok: true }
  | { ok: false; reason: "rate_limited"; retryAfterMs: number }
  | { ok: false; reason: "busy"; inFlight: number };

type RedisWithAdmit = Redis & {
  admit(rateKey: string, inflightKey: string, windowMs: number, limit: number, cap: number, leaseMs: number, ...jobIds: string[]): Promise<[string, number]>;
};

function withScript(redis: Redis): RedisWithAdmit {
  const r = redis as RedisWithAdmit;
  // defineCommand sends EVALSHA and falls back to EVAL once if the script is not cached.
  if (typeof r.admit !== "function") redis.defineCommand("admit", { numberOfKeys: 2, lua: SCRIPT });
  return r;
}

/**
 * Admit `jobIds` (all or none) for `rateKey`. limit 0 = no rate limit for this caller.
 */
export async function admit(
  redis: Redis,
  opts: { rateKey: string; limit: number; windowMs?: number; jobIds: string[] }
): Promise<Admission> {
  const [reason, value] = await withScript(redis).admit(
    opts.rateKey, INFLIGHT_KEY, opts.windowMs ?? 60000, opts.limit, MAX_IN_FLIGHT(), LEASE_MS(), ...opts.jobIds
  );
  if (reason === "ok") return { ok: true };
  if (reason === "rate_limited") return { ok: false, reason, retryAfterMs: Number(value) };
  return { ok: false, reason: "busy", inFlight: Number(value) };
}

/** Give capacity back (job finished, or enqueue failed after admission). */
export async function releaseAdmission(redis: Redis, jobIds: string[]): Promise<void> {
  if (jobIds.length) await redis.zrem(INFLIGHT_KEY, ...jobIds);
}

/** Per-user execution limit key (same key name as the old middleware). */
export const userRateKey = (userId: string) => `ratelimit:${userId}:execution`;

/** Sandbox callers authenticate with the internal secret: key on its hash, never the secret itself. */
export const sandboxRateKey = (secretOrIp: string) =>
  `ratelimit:sandbox:${createHash("sha256").update(secretOrIp).digest("hex").slice(0, 16)}`;
