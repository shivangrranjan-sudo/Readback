/**
 * Check retention and hourly rollups.
 *
 * Raw checks are the most voluminous table (one row per monitor per
 * interval). We keep them for a retention period (default 30 days) for
 * detailed debugging, and keep hourly aggregates forever for uptime and
 * latency trends.
 *
 * Invariants:
 *  - An hour is only rolled up once it has completely ended, and re-rolling
 *    an hour is idempotent (UPSERT recomputes from the raw rows).
 *  - Raw checks are only deleted for hours that have already been rolled up,
 *    so deletion can never lose data that isn't represented in a rollup.
 *  - Checks referenced as incident evidence (opening/resolving checks and
 *    timeline events) are kept: incident history must stay explainable.
 *  - Deletion happens in bounded batches so it never holds long locks.
 *  - A transaction-scoped advisory lock ensures only one worker runs this.
 */
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/database.ts";

const LOCK_ID = 727_102;
const DELETE_BATCH = 5_000;
const MAX_BATCHES_PER_RUN = 100;

export interface RetentionResult {
  ran: boolean;
  hoursRolledUp: number;
  checksDeleted: number;
}

/** Roll up all fully-elapsed hours from `since` (inclusive) to the start of the current hour. */
export async function rollupHours(db: Queryable, since: Date): Promise<number> {
  const r = await db.query(
    `INSERT INTO check_rollups (monitor_id, bucket_start, total, passed, degraded, failed, maintenance,
                                latency_count, latency_sum, latency_min, latency_max, latency_p50, latency_p95)
     SELECT monitor_id,
            date_trunc('hour', started_at) AS bucket,
            count(*),
            count(*) FILTER (WHERE status = 'passed' AND NOT in_maintenance),
            count(*) FILTER (WHERE status = 'degraded' AND NOT in_maintenance),
            count(*) FILTER (WHERE status = 'failed' AND NOT in_maintenance),
            count(*) FILTER (WHERE in_maintenance),
            count(latency_ms),
            COALESCE(sum(latency_ms), 0),
            min(latency_ms),
            max(latency_ms),
            percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE latency_ms IS NOT NULL),
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE latency_ms IS NOT NULL)
       FROM checks
      WHERE started_at >= date_trunc('hour', $1::timestamptz)
        AND started_at < date_trunc('hour', now())
      GROUP BY monitor_id, bucket
     ON CONFLICT (monitor_id, bucket_start) DO UPDATE SET
       total = EXCLUDED.total, passed = EXCLUDED.passed, degraded = EXCLUDED.degraded, failed = EXCLUDED.failed,
       maintenance = EXCLUDED.maintenance,
       latency_count = EXCLUDED.latency_count, latency_sum = EXCLUDED.latency_sum,
       latency_min = EXCLUDED.latency_min, latency_max = EXCLUDED.latency_max,
       latency_p50 = EXCLUDED.latency_p50, latency_p95 = EXCLUDED.latency_p95`,
    [since],
  );
  return r.rowCount;
}

export async function runRetention(ctx: AppContext, opts: { retentionDays: number }): Promise<RetentionResult> {
  return ctx.db.transaction(async (tx) => {
    const lock = await tx.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS ok", [LOCK_ID]);
    if (!lock.rows[0]?.ok) return { ran: false, hoursRolledUp: 0, checksDeleted: 0 };

    // Resume from the last rolled-up hour (re-rolling it in case late rows
    // arrived), or from the oldest check when nothing has been rolled up yet.
    const from = await tx.query<{ since: Date | null }>(
      `SELECT COALESCE((SELECT max(bucket_start) FROM check_rollups), (SELECT min(started_at) FROM checks)) AS since`,
    );
    const since = from.rows[0]?.since;
    const hoursRolledUp = since ? await rollupHours(tx, since) : 0;

    // Only delete inside hours that are now represented in rollups.
    let checksDeleted = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const del = await tx.query(
        `DELETE FROM checks WHERE id IN (
           SELECT c.id FROM checks c
            WHERE c.started_at < now() - make_interval(days => $1)
              AND c.started_at < date_trunc('hour', now())
              -- never delete a row whose hour isn't represented in a rollup
              AND EXISTS (SELECT 1 FROM check_rollups r
                           WHERE r.monitor_id = c.monitor_id AND r.bucket_start = date_trunc('hour', c.started_at))
              AND NOT EXISTS (SELECT 1 FROM incidents i
                               WHERE c.id IN (i.first_check_id, i.last_failure_check_id, i.resolving_check_id))
              AND NOT EXISTS (SELECT 1 FROM incident_events e WHERE e.check_id = c.id)
            LIMIT $2)`,
        [opts.retentionDays, DELETE_BATCH],
      );
      checksDeleted += del.rowCount;
      if (del.rowCount < DELETE_BATCH) break;
    }
    if (checksDeleted > 0) ctx.logger.info("retention: deleted old checks", { checksDeleted, retentionDays: opts.retentionDays });
    return { ran: true, hoursRolledUp, checksDeleted };
  });
}

export interface HistoryPoint {
  bucketStart: Date;
  total: number;
  passed: number;
  degraded: number;
  failed: number;
  /** Checks during maintenance windows; excluded from uptime. */
  maintenance: number;
  uptimePercent: number | null;
  latencyAvg: number | null;
  latencyP50: number | null;
  latencyP95: number | null;
  latencyMax: number | null;
}

/**
 * Long-term history for a monitor from rollups, at hourly or daily
 * resolution. Daily p50/p95 are approximated by the request-weighted mean of
 * the hourly percentiles (exact percentiles can't be merged from aggregates);
 * avg and max are exact.
 */
export async function monitorHistory(
  db: Queryable,
  monitorId: number,
  opts: { days: number; resolution: "hour" | "day" },
): Promise<{ points: HistoryPoint[]; uptimePercent: number | null; totalChecks: number }> {
  const r = await db.query<{
    bucket: Date; total: number; passed: number; degraded: number; failed: number; maintenance: number;
    lat_count: number; lat_sum: number; lat_max: number | null; p50: number | null; p95: number | null;
  }>(
    `SELECT date_trunc($3, bucket_start) AS bucket,
            sum(total)::int AS total, sum(passed)::int AS passed, sum(degraded)::int AS degraded, sum(failed)::int AS failed,
            sum(maintenance)::int AS maintenance,
            sum(latency_count)::int AS lat_count, sum(latency_sum)::float AS lat_sum, max(latency_max) AS lat_max,
            (sum(latency_p50 * latency_count) / NULLIF(sum(latency_count) FILTER (WHERE latency_p50 IS NOT NULL), 0))::float AS p50,
            (sum(latency_p95 * latency_count) / NULLIF(sum(latency_count) FILTER (WHERE latency_p95 IS NOT NULL), 0))::float AS p95
       FROM check_rollups
      WHERE monitor_id = $1 AND bucket_start >= now() - make_interval(days => $2)
      GROUP BY 1 ORDER BY 1`,
    [monitorId, opts.days, opts.resolution],
  );
  let total = 0;
  let counted = 0;
  let healthy = 0;
  const points = r.rows.map((row) => {
    const judged = row.passed + row.degraded + row.failed; // excludes maintenance
    total += row.total;
    counted += judged;
    healthy += row.passed + row.degraded;
    return {
      bucketStart: row.bucket,
      total: row.total,
      passed: row.passed,
      degraded: row.degraded,
      failed: row.failed,
      maintenance: row.maintenance,
      // "Up" = the API answered acceptably; degraded (slow but correct) counts as up.
      uptimePercent: judged ? round2(((row.passed + row.degraded) / judged) * 100) : null,
      latencyAvg: row.lat_count ? Math.round(row.lat_sum / row.lat_count) : null,
      latencyP50: row.p50 === null ? null : Math.round(row.p50),
      latencyP95: row.p95 === null ? null : Math.round(row.p95),
      latencyMax: row.lat_max,
    };
  });
  return { points, uptimePercent: counted ? round2((healthy / counted) * 100) : null, totalChecks: total };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
