import type { Queryable } from "../db/database.ts";
import { notFound } from "../lib/errors.ts";
import { getMonitor } from "../monitors/monitorService.ts";
import { latencySamples } from "./checkService.ts";
import { computeBaseline, DEFAULT_LATENCY_CONFIG, evaluateLatency } from "./latency.ts";
import { gapsBetween, monitorCoverage } from "./coverage.ts";

const CHECK_COLUMNS = `
  id, monitor_id AS "monitorId", trigger, status, failure_kind AS "failureKind", error_message AS "errorMessage",
  http_status AS "httpStatus", latency_ms AS "latencyMs", ttfb_ms AS "ttfbMs", content_type AS "contentType",
  response_bytes AS "responseBytes", final_url AS "finalUrl", attempts, baseline_id AS "baselineId",
  in_maintenance AS "inMaintenance", diagnosis->>'verdict' AS "verdict", diagnosis->>'evidence' AS "evidence",
  started_at AS "startedAt", finished_at AS "finishedAt"`;

const DETAIL_COLUMNS = `${CHECK_COLUMNS},
  assertion_results AS "assertionResults", contract_issues AS "contractIssues", schema_changes AS "schemaChanges",
  observed_schema AS "observedSchema", latency, timings, diagnosis`;

export async function listChecks(
  db: Queryable,
  monitorId: number,
  opts: { limit?: number; beforeId?: number; status?: string } = {},
) {
  const params: unknown[] = [monitorId];
  let where = "monitor_id = $1";
  if (opts.beforeId) {
    params.push(opts.beforeId);
    where += ` AND id < $${params.length}`;
  }
  if (opts.status) {
    params.push(opts.status);
    where += ` AND status = $${params.length}`;
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  params.push(limit);
  // Summary rows plus the (small) assertion/contract issue counts; full detail via getCheck.
  const r = await db.query<{ id: number }>(
    `SELECT ${CHECK_COLUMNS},
            jsonb_array_length(contract_issues) AS "contractIssueCount",
            (SELECT count(*) FROM jsonb_array_elements(assertion_results) a WHERE (a->>'passed')::boolean = false)::int
              AS "failedAssertionCount",
            jsonb_array_length(schema_changes) AS "schemaChangeCount"
       FROM checks WHERE ${where} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  const last = r.rows.at(-1);
  return { checks: r.rows, nextCursor: r.rows.length === limit && last ? last.id : null };
}

export async function getCheck(db: Queryable, id: number) {
  // The neighbouring checks' results tell a one-off blip (fine before and
  // after) apart from the start or middle of a real problem.
  const r = await db.query(
    `SELECT ${DETAIL_COLUMNS},
            (SELECT p.status FROM checks p WHERE p.monitor_id = c.monitor_id AND p.id < c.id ORDER BY p.id DESC LIMIT 1) AS "previousStatus",
            (SELECT n.status FROM checks n WHERE n.monitor_id = c.monitor_id AND n.id > c.id ORDER BY n.id LIMIT 1) AS "nextStatus"
       FROM checks c WHERE id = $1`,
    [id],
  );
  if (!r.rows[0]) throw notFound("Check");
  return r.rows[0];
}

/** Latency series plus the current robust baseline, for charts. */
export async function latencyOverview(db: Queryable, monitorId: number, points = 200) {
  const monitor = await getMonitor(db, monitorId);
  const series = await db.query(
    `SELECT id, started_at AS "startedAt", latency_ms AS "latencyMs", status
       FROM (SELECT * FROM checks WHERE monitor_id = $1 AND latency_ms IS NOT NULL ORDER BY started_at DESC LIMIT $2) t
      ORDER BY started_at`,
    [monitorId, Math.min(points, 1000)],
  );
  const baseline = computeBaseline(await latencySamples(db, monitor));
  const threshold = baseline ? evaluateLatency(0, baseline).thresholdMs : null;
  return {
    baseline,
    thresholdMs: threshold,
    minSamples: DEFAULT_LATENCY_CONFIG.minSamples,
    baselineSince: monitor.latencyBaselineSince,
    series: series.rows,
  };
}

export async function dashboardSummary(db: Queryable) {
  const r = await db.query<{ id: number; enabled: boolean; intervalSeconds: number; createdAt: Date }>(
    `SELECT m.id, m.name, m.url, m.method, m.enabled, m.created_at AS "createdAt", m.deprecation, m.last_status AS "lastStatus", m.last_checked_at AS "lastCheckedAt",
            m.interval_seconds AS "intervalSeconds", m.openapi_spec_id IS NOT NULL AS "hasSpec",
            (SELECT latency_ms FROM checks c WHERE c.monitor_id = m.id ORDER BY c.id DESC LIMIT 1) AS "lastLatencyMs",
            (SELECT json_build_object('id', i.id, 'category', i.category, 'title', i.title, 'openedAt', i.opened_at)
               FROM incidents i WHERE i.monitor_id = m.id AND i.status = 'open') AS "openIncident",
            (SELECT count(*) FROM schema_drifts d WHERE d.monitor_id = m.id AND d.status = 'open')::int AS "openDrifts",
            (SELECT b.status FROM schema_baselines b WHERE b.monitor_id = m.id AND b.status IN ('learning','active')) AS "baselineStatus",
            EXISTS (SELECT 1 FROM maintenance_windows w WHERE (w.monitor_id = m.id OR w.monitor_id IS NULL)
                      AND w.starts_at <= now() AND w.ends_at > now()) AS "inMaintenance",
            COALESCE((SELECT json_agg(s.status ORDER BY s.id) FROM
               (SELECT id, status FROM checks c WHERE c.monitor_id = m.id ORDER BY id DESC LIMIT 30) s), '[]'::json) AS "recentStatuses",
            -- Same 30 checks as recentStatuses, for the card's latency sparkline (null = no response).
            COALESCE((SELECT json_agg(s.latency_ms ORDER BY s.id) FROM
               (SELECT id, latency_ms FROM checks c WHERE c.monitor_id = m.id ORDER BY id DESC LIMIT 30) s), '[]'::json) AS "recentLatencies",
            m.next_run_at AS "nextRunAt",
            -- Last 24 hours, maintenance excluded; "up" = passed or degraded (same rule as history and the status page).
            u.judged AS "checks24h",
            CASE WHEN u.judged > 0 THEN round(100.0 * u.up / u.judged, 2)::float END AS "uptime24h"
       FROM monitors m
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS judged, count(*) FILTER (WHERE c.status <> 'failed')::int AS up
           FROM checks c
          WHERE c.monitor_id = m.id AND NOT c.in_maintenance AND c.started_at >= now() - interval '24 hours'
       ) u
      ORDER BY m.id`,
  );
  // Uptime only counts checks that ran. Coverage says how much of the day
  // that was: "100% up" over a day Readback watched for 6 hours isn't 100%.
  const to = new Date();
  const from = new Date(to.getTime() - 24 * 3_600_000);
  const gaps = await gapsBetween(db, from, to);
  return r.rows.map((m) => {
    const c = monitorCoverage(gaps, m, from, to);
    return { ...m, coverage24h: c.coveragePct, missedChecks24h: c.missedChecks };
  });
}

/**
 * Every check across all monitors in a recent window, oldest first, for the
 * fleet timeline on the Monitors page. Seeing all monitors on one time axis
 * shows correlated failures (everything red at 14:02 = a shared dependency)
 * that per-monitor views hide. Capped so a large fleet can't return an
 * unbounded payload; when capped, the newest checks are kept.
 */
export async function fleetTimeline(db: Queryable, minutes = 60, cap = 5000) {
  const window = Math.min(Math.max(Math.trunc(minutes), 5), 1440);
  const r = await db.query<{ monitorId: number; id: number; status: string; latencyMs: number | null; at: Date; inMaintenance: boolean }>(
    `SELECT * FROM (
       SELECT monitor_id AS "monitorId", id, status, latency_ms AS "latencyMs", started_at AS at, in_maintenance AS "inMaintenance"
         FROM checks
        WHERE started_at >= now() - make_interval(mins => $1)
        ORDER BY started_at DESC
        LIMIT $2) t
     ORDER BY at`,
    [window, cap],
  );
  const now = new Date();
  const from = new Date(now.getTime() - window * 60_000);
  // Periods nobody was watching, drawn across every lane.
  const gaps = await gapsBetween(db, from, now);
  return { from, to: now, minutes: window, truncated: r.rows.length === cap, checks: r.rows, gaps };
}
