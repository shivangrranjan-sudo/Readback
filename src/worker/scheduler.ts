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
 *   3. Kick off delivery of pending notifications (in the background, so a
 *      slow receiver never delays the next claim).
 * Before claiming, the worker refreshes the shared heartbeat (every
 * HEARTBEAT_INTERVAL_MS); a heartbeat that had gone stale means nobody was
 * watching, and that period is recorded as an observation gap (coverage.ts).
 * Rollups and retention run on their own hourly timer, outside this loop.
 *
 * Why not BullMQ/Redis? At this scale Postgres already gives us everything a
 * queue would: atomic claiming, leases, durability and multi-worker safety —
 * with one fewer service to deploy, secure and keep consistent with the DB.
 * See docs/DECISIONS.md.
 */
import type { AppContext } from "../context.ts";
import { dispatchDueNotifications } from "../notifications/dispatcher.ts";
import { executeMonitorCheck, leaseSecondsSql } from "../monitoring/checkService.ts";
import { runRetention } from "../maintenance/retention.ts";
import { HEARTBEAT_INTERVAL_MS, recordHeartbeat } from "../monitoring/coverage.ts";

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
        SET lease_expires_at = now() + make_interval(secs => ${leaseSecondsSql("m.")}),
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
  let dispatching: Promise<void> | null = null;
  let maintaining: Promise<void> | null = null;
  let maintenanceTimer: NodeJS.Timeout | null = null;
  const maintenanceEvery = opts.maintenanceIntervalMs ?? 3_600_000;
  let lastHeartbeat = 0;
  const log = ctx.logger.child({ component: "worker" });

  const runOne = (monitorId: number) => {
    const p = executeMonitorCheck(ctx, monitorId, "scheduled")
      .then((r) => log.debug("scheduled check finished", { monitorId, checkId: r.checkId, status: r.outcome.status }))
      .catch((err) => log.error("scheduled check crashed", { monitorId, error: err }))
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  // The three jobs are independent: a failure or a slow run of one must not
  // delay the others. Claiming is awaited (it is one fast query); webhook
  // delivery and retention run in the background, one run at a time each.
  const dispatch = () => {
    if (dispatching) return dispatching;
    dispatching = dispatchDueNotifications(ctx)
      .then(() => undefined)
      .catch((err) => log.error("notification dispatch failed", { error: err }))
      .finally(() => {
        dispatching = null;
      });
    return dispatching;
  };

  const maintain = () => {
    if (maintaining) return maintaining;
    maintaining = runRetention(ctx, { retentionDays: opts.retentionDays ?? 30 })
      .then((r) => {
        if (r.ran) log.debug("retention run", { ...r });
      })
      .catch((err) => log.error("retention run failed", { error: err }))
      .finally(() => {
        maintaining = null;
      });
    return maintaining;
  };

  const heartbeat = async () => {
    if (Date.now() - lastHeartbeat < HEARTBEAT_INTERVAL_MS) return;
    try {
      const gap = await recordHeartbeat(ctx.db);
      lastHeartbeat = Date.now();
      if (gap) {
        log.warn("monitoring was not running; recorded an observation gap", {
          from: gap.startedAt,
          to: gap.endedAt,
          seconds: gap.durationSeconds,
        });
      }
    } catch (err) {
      log.error("heartbeat failed", { error: err });
    }
  };

  const tick = async () => {
    // First, so a gap is on record before the catch-up checks that follow it.
    await heartbeat();
    try {
      const ids = await claimDueMonitors(ctx, opts.concurrency - inFlight.size);
      ids.forEach(runOne);
    } catch (err) {
      log.error("claiming due monitors failed", { error: err });
    }
    void dispatch();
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
    // Rollups + retention on their own clock, never inside the check loop.
    void maintain();
    maintenanceTimer = setInterval(() => void maintain(), maintenanceEvery);
    maintenanceTimer.unref();
  }

  return {
    async tick() {
      await tick();
      await Promise.all([...inFlight]);
      // Checks may have queued notifications: deliver those too.
      await dispatching;
      await dispatch();
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      if (maintenanceTimer) clearInterval(maintenanceTimer);
      await ticking;
      // Graceful shutdown: let running checks finish so their results and
      // leases are written rather than abandoned.
      await Promise.all([...inFlight, dispatching, maintaining]);
      log.info("worker stopped");
    },
  };
}
