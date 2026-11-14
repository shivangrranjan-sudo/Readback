/**
 * Data for the public status page: an unauthenticated, read-only summary
 * meant for the people who USE the monitored APIs.
 *
 * Because anyone can read it, it is deliberately minimal:
 *   exposed:  monitor names, a coarse state, uptime percentages, incident
 *             titles (our own fixed category titles) and times.
 *   never:    URLs, headers, error messages, response details, ids of
 *             checks/specs, credentials, or disabled monitors.
 * It is off unless PUBLIC_STATUS_PAGE=true, and the result is cached for a
 * few seconds so the endpoint cannot be used to load the database.
 *
 * Uptime uses the hourly rollups where they exist and the raw checks for
 * hours not rolled up yet (the current hour, or a fresh install), so the
 * number is right from the first check. "Up" means passed or degraded
 * (slow but correct); checks during maintenance windows are excluded.
 */
import type { Queryable } from "../db/database.ts";

export type PublicState = "operational" | "degraded" | "down" | "maintenance" | "unknown";

export interface StatusPage {
  generatedAt: string;
  days: number;
  overall: PublicState;
  monitors: {
    name: string;
    state: PublicState;
    uptimePercent: number | null;
    lastCheckedAt: string | null;
    incident: { title: string; since: string } | null;
    /** Oldest first; one entry per day in the window. null = no data that day. */
    daily: { date: string; uptimePercent: number | null }[];
  }[];
  recentIncidents: { monitor: string; title: string; openedAt: string; resolvedAt: string | null }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export async function buildStatusPage(db: Queryable, days = 30): Promise<StatusPage> {
  const monitors = await db.query<{
    id: number; name: string; last_status: string | null; last_checked_at: Date | null;
    incident_title: string | null; incident_category: string | null; incident_since: Date | null; in_maintenance: boolean;
  }>(
    `SELECT m.id, m.name, m.last_status, m.last_checked_at,
            i.title AS incident_title, i.category AS incident_category, i.opened_at AS incident_since,
            EXISTS (SELECT 1 FROM maintenance_windows w WHERE (w.monitor_id = m.id OR w.monitor_id IS NULL)
                      AND w.starts_at <= now() AND w.ends_at > now()) AS in_maintenance
       FROM monitors m LEFT JOIN incidents i ON i.monitor_id = m.id AND i.status = 'open'
      WHERE m.enabled ORDER BY m.name, m.id`,
  );

  // Days are UTC calendar days, computed here rather than with the database
  // session's time zone, so the buckets line up with the dates we render.
  const today = new Date();
  const windowStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (days - 1)));
  const daily = await db.query<{ monitor_id: number; day: string; up: number; judged: number }>(
    `WITH hourly AS (
       SELECT monitor_id, bucket_start, passed + degraded AS up, passed + degraded + failed AS judged
         FROM check_rollups WHERE bucket_start >= $1::timestamptz
       UNION ALL
       SELECT c.monitor_id, date_trunc('hour', c.started_at),
              count(*) FILTER (WHERE c.status <> 'failed' AND NOT c.in_maintenance)::int,
              count(*) FILTER (WHERE NOT c.in_maintenance)::int
         FROM checks c
        WHERE c.started_at >= $1::timestamptz
          AND NOT EXISTS (SELECT 1 FROM check_rollups r
                           WHERE r.monitor_id = c.monitor_id AND r.bucket_start = date_trunc('hour', c.started_at))
        GROUP BY 1, 2)
     SELECT monitor_id, to_char(bucket_start AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sum(up)::int AS up, sum(judged)::int AS judged
       FROM hourly GROUP BY 1, 2`,
    [windowStart],
  );

  const recent = await db.query<{ monitor: string; title: string; opened_at: Date; resolved_at: Date | null }>(
    `SELECT m.name AS monitor, i.title, i.opened_at, i.resolved_at
       FROM incidents i JOIN monitors m ON m.id = i.monitor_id
      WHERE m.enabled AND i.opened_at >= now() - interval '14 days'
      ORDER BY i.opened_at DESC LIMIT 20`,
  );

  const byMonitor = new Map<number, Map<string, { up: number; judged: number }>>();
  for (const row of daily.rows) {
    if (!byMonitor.has(row.monitor_id)) byMonitor.set(row.monitor_id, new Map());
    byMonitor.get(row.monitor_id)!.set(row.day, { up: row.up, judged: row.judged });
  }
  const dates = Array.from({ length: days }, (_, i) => {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (days - 1 - i)));
    return dayKey(d);
  });

  const out = monitors.rows.map((m) => {
    const perDay = byMonitor.get(m.id) ?? new Map<string, { up: number; judged: number }>();
    let up = 0;
    let judged = 0;
    const series = dates.map((date) => {
      const d = perDay.get(date);
      if (d) {
        up += d.up;
        judged += d.judged;
      }
      return { date, uptimePercent: d && d.judged > 0 ? round2((d.up / d.judged) * 100) : null };
    });
    let state: PublicState;
    if (m.in_maintenance) state = "maintenance";
    else if (m.incident_title) state = m.incident_category === "latency_anomaly" ? "degraded" : "down";
    else if (m.last_status === null) state = "unknown";
    // A failing check below the incident threshold is not yet an outage.
    else state = m.last_status === "passed" ? "operational" : "degraded";
    return {
      name: m.name,
      state,
      uptimePercent: judged > 0 ? round2((up / judged) * 100) : null,
      lastCheckedAt: m.last_checked_at?.toISOString() ?? null,
      incident: m.incident_title && !m.in_maintenance ? { title: m.incident_title, since: m.incident_since!.toISOString() } : null,
      daily: series,
    };
  });

  const states = new Set(out.map((m) => m.state));
  const overall: PublicState = states.has("down")
    ? "down"
    : states.has("degraded")
      ? "degraded"
      : states.has("maintenance")
        ? "maintenance"
        : states.has("operational")
          ? "operational"
          : "unknown";

  return {
    generatedAt: new Date().toISOString(),
    days,
    overall,
    monitors: out,
    recentIncidents: recent.rows.map((r) => ({
      monitor: r.monitor, title: r.title, openedAt: r.opened_at.toISOString(), resolvedAt: r.resolved_at?.toISOString() ?? null,
    })),
  };
}

/** Wrap a loader so concurrent/rapid callers share one result for `ttlMs`. */
export function cached<T>(load: () => Promise<T>, ttlMs: number): () => Promise<T> {
  let value: { at: number; data: Promise<T> } | null = null;
  return () => {
    if (!value || Date.now() - value.at >= ttlMs) {
      const data = load();
      value = { at: Date.now(), data };
      // Never cache a failure.
      data.catch(() => {
        if (value?.data === data) value = null;
      });
    }
    return value.data;
  };
}
