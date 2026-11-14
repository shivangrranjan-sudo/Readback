/**
 * Small in-memory rate limiters (no dependency, no Redis).
 *
 * Two uses:
 *  - failed-authentication lockout: after `limit` wrong tokens from one
 *    address within the window, that address gets 429 until the window
 *    passes. Only FAILURES are counted, so normal use is never throttled,
 *    but a blocked address is refused before its token is even looked at —
 *    otherwise guessing could simply continue.
 *  - a general per-address request ceiling for expensive endpoints.
 *
 * State is per process. With several API replicas each keeps its own count,
 * which only makes the effective limit N times looser — acceptable for a
 * brute-force brake (a 128-bit token is not guessable at any of these rates).
 */
export interface RateLimiter {
  /** Seconds until the key may try again, or 0 if it is not blocked. */
  blockedFor(key: string): number;
  /** Record one event. Returns true if the key is now over the limit. */
  hit(key: string): boolean;
  reset(key: string): void;
  /** Number of tracked keys (for tests). */
  size(): number;
}

export function createRateLimiter(opts: { limit: number; windowMs: number; maxKeys?: number; now?: () => number }): RateLimiter {
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? 10_000;
  const entries = new Map<string, { count: number; resetAt: number }>();

  const live = (key: string) => {
    const e = entries.get(key);
    if (e && e.resetAt <= now()) {
      entries.delete(key);
      return undefined;
    }
    return e;
  };

  const prune = () => {
    const t = now();
    for (const [k, e] of entries) if (e.resetAt <= t) entries.delete(k);
    // Still full of live entries (a flood from many addresses): drop the
    // oldest so memory stays bounded. Map iteration is insertion-ordered.
    for (const k of entries.keys()) {
      if (entries.size < maxKeys) break;
      entries.delete(k);
    }
  };

  return {
    blockedFor(key) {
      const e = live(key);
      return e && e.count >= opts.limit ? Math.max(1, Math.ceil((e.resetAt - now()) / 1000)) : 0;
    },
    hit(key) {
      let e = live(key);
      if (!e) {
        if (entries.size >= maxKeys) prune();
        e = { count: 0, resetAt: now() + opts.windowMs };
        entries.set(key, e);
      }
      e.count++;
      return e.count >= opts.limit;
    },
    reset(key) {
      entries.delete(key);
    },
    size: () => entries.size,
  };
}
