// In-memory, per process. Only failed auth attempts are counted for the lockout.
export interface RateLimiter {
  blockedFor(key: string): number;
  hit(key: string): boolean;
  reset(key: string): void;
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
    // still full: evict the oldest (Map iteration is insertion-ordered)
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
