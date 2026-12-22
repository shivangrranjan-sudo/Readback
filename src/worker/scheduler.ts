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
  tick(): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkerOptions {
  concurrency: number;
  pollMs: number;
  retentionDays?: number;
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
    // Heartbeat first so a gap is recorded before the catch-up checks.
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
    void maintain();
    maintenanceTimer = setInterval(() => void maintain(), maintenanceEvery);
    maintenanceTimer.unref();
  }

  return {
    async tick() {
      await tick();
      await Promise.all([...inFlight]);
      await dispatching;
      await dispatch();
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      if (maintenanceTimer) clearInterval(maintenanceTimer);
      await ticking;
      await Promise.all([...inFlight, dispatching, maintaining]);
      log.info("worker stopped");
    },
  };
}
