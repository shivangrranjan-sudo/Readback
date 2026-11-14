import type { Queryable } from "../db/database.ts";
import { notFound } from "../lib/errors.ts";
import { getMonitor } from "../monitors/monitorService.ts";
import { latencySamples } from "./checkService.ts";
import { computeBaseline, DEFAULT_LATENCY_CONFIG, evaluateLatency } from "./latency.ts";

const CHECK_COLUMNS = `
  id, monitor_id AS "monitorId", trigger, status, failure_kind AS "failureKind", error_message AS "errorMessage",
  http_status AS "httpStatus", latency_ms AS "latencyMs", ttfb_ms AS "ttfbMs", content_type AS "contentType",
  response_bytes AS "responseBytes", final_url AS "finalUrl", attempts, baseline_id AS "baselineId",
  in_maintenance AS "inMaintenance",
  started_at AS "startedAt", finished_at AS "finishedAt"`;

const DETAIL_COLUMNS = `${CHECK_COLUMNS},
  assertion_results AS "assertionResults", contract_issues AS "contractIssues", schema_changes AS "schemaChanges",
  observed_schema AS "observedSchema", latency`;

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
  const r = await db.query(`SELECT ${DETAIL_COLUMNS} FROM checks WHERE id = $1`, [id]);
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
  const r = await db.query(
    `SELECT m.id, m.name, m.url, m.method, m.enabled, m.last_status AS "lastStatus", m.last_checked_at AS "lastCheckedAt",
            m.interval_seconds AS "intervalSeconds", m.openapi_spec_id IS NOT NULL AS "hasSpec",
            (SELECT latency_ms FROM checks c WHERE c.monitor_id = m.id ORDER BY c.id DESC LIMIT 1) AS "lastLatencyMs",
            (SELECT json_build_object('id', i.id, 'category', i.category, 'title', i.title, 'openedAt', i.opened_at)
               FROM incidents i WHERE i.monitor_id = m.id AND i.status = 'open') AS "openIncident",
            (SELECT count(*) FROM schema_drifts d WHERE d.monitor_id = m.id AND d.status = 'open')::int AS "openDrifts",
            (SELECT b.status FROM schema_baselines b WHERE b.monitor_id = m.id AND b.status IN ('learning','active')) AS "baselineStatus",
            EXISTS (SELECT 1 FROM maintenance_windows w WHERE (w.monitor_id = m.id OR w.monitor_id IS NULL)
                      AND w.starts_at <= now() AND w.ends_at > now()) AS "inMaintenance",
            COALESCE((SELECT json_agg(s.status ORDER BY s.id) FROM
               (SELECT id, status FROM checks c WHERE c.monitor_id = m.id ORDER BY id DESC LIMIT 30) s), '[]'::json) AS "recentStatuses"
       FROM monitors m ORDER BY m.id`,
  );
  return r.rows;
}
