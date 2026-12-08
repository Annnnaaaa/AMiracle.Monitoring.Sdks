// Security boundary (spec §3, global constraints "Tunnel limits"): same-origin only, and a
// per-visitor rate cap, enforced before anything is read or forwarded. Both checks are cheap and
// synchronous (no I/O here, matching core/settings.ts's own rule) so a flood of abuse never does
// more work than a header comparison and a map lookup.

export const DEFAULT_RATE_PER_MINUTE = 30;
/** The replay kinds (`v`, `r`) have a bucket of their own, so a recording never uses up the
 *  visitor's allowance for telemetry (global constraints: 20 a minute). */
export const DEFAULT_REPLAY_RATE_PER_MINUTE = 20;
const WINDOW_MS = 60_000;

/** The rate-limit key is a visitor IP, which an attacker who can make the resolved IP arbitrary
 *  (e.g. by cycling a spoofed header an adapter has not locked down) could otherwise use to grow
 *  this map without bound. Capped, with the oldest entry evicted once full. */
export const MAX_RATE_LIMIT_ENTRIES = 10_000;

/**
 * Same-origin only. `Sec-Fetch-Site` is the strongest signal when a browser sends it (every
 * same-origin fetch/XHR POST from a modern browser does): anything other than "same-origin" is
 * rejected outright, regardless of what `Origin` says. Otherwise `Origin` must be present and
 * match the request's own origin. A request with neither header is rejected -- there is nothing
 * left to verify same-origin with, and "fail closed" is the point of this guard.
 */
export function isSameOrigin(request: Request): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== null) return secFetchSite === "same-origin";

  const origin = request.headers.get("origin");
  if (origin === null) return false;

  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

/**
 * A fixed one-minute window per key (visitor IP, or a shared bucket for visitors with no
 * resolvable IP). Module-level state is intentional: one tunnel endpoint serves every visitor of
 * the app it is mounted in, for the life of the process/isolate.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>();

  /** Returns true when `key` has already made more than `limit` requests in the current window. */
  isLimited(key: string, limit: number, now: number = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || now - entry.windowStart >= WINDOW_MS) {
      // A new window for this key: re-insert so Map's insertion order keeps tracking recency
      // (needed for the oldest-first eviction below), and only pay the sweep's O(n) cost once
      // the map is actually full enough to need the room.
      this.hits.delete(key);
      if (this.hits.size >= MAX_RATE_LIMIT_ENTRIES) this.sweepExpired(now);
      if (this.hits.size >= MAX_RATE_LIMIT_ENTRIES) this.evictOldest();
      this.hits.set(key, { count: 1, windowStart: now });
      return false;
    }
    entry.count += 1;
    return entry.count > limit;
  }

  /** Visible for tests: proves the map does not grow without bound. */
  get size(): number {
    return this.hits.size;
  }

  private sweepExpired(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= WINDOW_MS) this.hits.delete(key);
    }
  }

  private evictOldest(): void {
    const oldestKey = this.hits.keys().next().value;
    if (oldestKey !== undefined) this.hits.delete(oldestKey);
  }
}

export const defaultRateLimiter = new RateLimiter();

export function isRateLimited(key: string, limit: number = DEFAULT_RATE_PER_MINUTE, limiter: RateLimiter = defaultRateLimiter): boolean {
  return limiter.isLimited(key, limit);
}

export const replayRateLimiter = new RateLimiter();
