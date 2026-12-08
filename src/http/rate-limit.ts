import type { Db } from "../db.ts";

export type RateLimitDecision = {
  allowed: boolean;
  count: number;
  limit: number;
  resetAt: number;
};

let writesSincePrune = 0;
const PRUNE_EVERY = 500;

/**
 * Fixed-window rate limit stored in the shared database.
 *
 * The limiter used to live in a process-level Map, so limits reset on deploy and
 * multiplied by the number of instances behind a load balancer. Keeping the
 * window row in SQLite makes the limit hold across restarts and across every
 * process that shares the database. The window start is part of the key, so a
 * new window never inherits the previous count.
 *
 * Failure is closed: if the database cannot record the attempt, the caller
 * receives an error rather than an unlimited pass.
 */
export function rateLimit(
  db: Db,
  key: string,
  max: number,
  windowSeconds: number,
  now = Date.now(),
): RateLimitDecision {
  const windowMs = Math.max(1, Math.floor(windowSeconds)) * 1000;
  const windowStart = Math.floor(now / windowMs) * windowMs;

  db.prepare(
    `INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket_key, window_start) DO UPDATE SET count = count + 1`,
  ).run(key, windowStart);

  const row = db.prepare("SELECT count FROM rate_limits WHERE bucket_key = ? AND window_start = ?").get(key, windowStart) as
    | { count: number }
    | undefined;
  const count = row?.count ?? 1;

  writesSincePrune += 1;
  if (writesSincePrune >= PRUNE_EVERY) {
    writesSincePrune = 0;
    db.prepare("DELETE FROM rate_limits WHERE window_start < ?").run(windowStart - windowMs * 2);
  }

  return { allowed: count <= max, count, limit: max, resetAt: windowStart + windowMs };
}

/** Test seam: clear every window without touching production data paths. */
export function resetRateLimits(db: Db): void {
  db.prepare("DELETE FROM rate_limits").run();
  writesSincePrune = 0;
}
