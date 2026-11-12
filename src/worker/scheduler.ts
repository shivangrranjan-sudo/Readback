/**
 * Background scheduler + worker, backed by PostgreSQL (no Redis).
 *
 * Each poll:
 *   1. Atomically CLAIM due monitors: rows with next_run_at <= now() and no
 *      live lease, selected with FOR UPDATE SKIP LOCKED so multiple worker
 *      processes never claim the same monitor. Claiming sets a lease (crash
 *      safety: an abandoned lease simply expires) and schedules next_run_at
 *      one interval ahead with ±5% jitter, so monitors created together don't
 *      fire in lock-step forever.
 *   2. Execute claimed checks with bounded concurrency.
 *   3. Deliver pending webhook notifications.
 *
 * Why not BullMQ/Redis? At this scale Postgres already gives us everything a
 * queue would: atomic claiming, leases, durability and multi-worker safety —
 * with one fewer service to deploy, secure and keep consistent with the DB.
 * See docs/DECISIONS.md.
 */
import type { AppContext } from "../context.ts";
import { dispatchDueNotifications } from "../notifications/dispatcher.ts";
import { executeMonitorCheck } from "../monitoring/checkService.ts";
import { runRetention } from "../maintenance/retention.ts";

export async function claimDueMonitors(ctx: AppContext, limit: number): Promise<number[]> {
  if (limit <= 0) return [];
  const r = await ctx.db.query<{ id: number }>(
    `WITH due AS (
       SELECT id FROM monitors
        WHERE enabled AND next_run_at <= now()
          AND (lease_expires_at IS NULL OR lease_expires_at < now())
        ORDER BY next_run_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED)
     UPDATE monitors m
        SET lease_expires_at = now() + make_interval(secs => (m.timeout_ms * (m.max_retries + 1)) / 1000.0 + 60),
            next_run_at = now() + make_interval(secs => m.interval_seconds * (0.95 + random() * 0.1))
       FROM due WHERE m.id = due.id
     RETURNING m.id`,
    [limit],
  );
  return r.rows.map((row) => row.id);
}

export interface Worker {
  /** Run one scheduling pass and wait for it to finish (used by tests). */
  tick(): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkerOptions {
  concurrency: number;
  pollMs: number;
  /** Raw check retention; rollups are kept forever. */
  retentionDays?: number;
  /** How often to run rollups + retention (default: hourly). */
  maintenanceIntervalMs?: number;
  autoStart?: boolean;
}

export function startWorker(ctx: AppContext, opts: WorkerOptions): Worker {
  const inFlight = new Set<Promise<unknown>>();
  let timer: NodeJS.Timeout | null = null;
  let stopping = false;
  let ticking: Promise<void> | null = null;
  let lastMaintenance = 0;
  const maintenanceEvery = opts.maintenanceIntervalMs ?? 3_600_000;
  const log = ctx.logger.child({ component: "worker" });

  const runOne = (monitorId: number) => {
    const p = executeMonitorCheck(ctx, monitorId, "scheduled")
      .then((r) => log.debug("scheduled check finished", { monitorId, checkId: r.checkId, status: r.outcome.status }))
      .catch((err) => log.error("scheduled check crashed", { monitorId, error: err }))
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  const tick = async () => {
    try {
      const ids = await claimDueMonitors(ctx, opts.concurrency - inFlight.size);
      ids.forEach(runOne);
      await dispatchDueNotifications(ctx);
      if (Date.now() - lastMaintenance >= maintenanceEvery) {
        lastMaintenance = Date.now();
        const r = await runRetention(ctx, { retentionDays: opts.retentionDays ?? 30 });
        if (r.ran) log.debug("retention run", { ...r });
      }
    } catch (err) {
      log.error("worker tick failed", { error: err });
    }
  };

  const loop = () => {
    if (stopping) return;
    ticking = tick().finally(() => {
      ticking = null;
      if (!stopping) timer = setTimeout(loop, opts.pollMs);
    });
  };
  if (opts.autoStart !== false) {
    log.info("worker started", { concurrency: opts.concurrency, pollMs: opts.pollMs });
    loop();
  }

  return {
    async tick() {
      await tick();
      await Promise.all([...inFlight]);
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      await ticking;
      // Graceful shutdown: let running checks finish so their results and
      // leases are written rather than abandoned.
      await Promise.all([...inFlight]);
      log.info("worker stopped");
    },
  };
}
