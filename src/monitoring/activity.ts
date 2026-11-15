/**
 * The "Recent activity" feed on the Monitors page: one time-ordered list of
 * the things an operator cares about, gathered from the tables that already
 * record them. Nothing new is stored; this is a read-only view.
 *
 *   incident.opened / incident.resolved / incident.category_changed
 *   drift.detected          a new schema change was first seen
 *   alert.delivered / alert.failed
 *   maintenance.started     a window that has begun (past or ongoing)
 *   monitor.created
 *   observer.gap            Readback itself wasn't running for a while
 *   deprecation.announced   an API announced a deprecation or shutdown date (headers)
 *   value_drift.detected    a field started (or stopped) arriving null or empty
 *
 * Like the rest of the API it returns names and our own titles, never
 * response bodies or credentials.
 */
import type { Queryable } from "../db/database.ts";

export type ActivityType =
  | "incident.opened"
  | "incident.resolved"
  | "incident.category_changed"
  | "drift.detected"
  | "alert.delivered"
  | "alert.failed"
  | "maintenance.started"
  | "monitor.created"
  | "observer.gap"
  | "deprecation.announced"
  | "value_drift.detected";

export interface ActivityItem {
  type: ActivityType;
  at: Date;
  /** Null for maintenance windows that cover all monitors. */
  monitorId: number | null;
  monitorName: string | null;
  incidentId: number | null;
  driftId: number | null;
  /** Incident title, drift summary, channel name or maintenance reason, depending on type. */
  title: string | null;
  /** New category (category_changed), number of changes (drift), event name (alerts) or gap length in seconds. */
  detail: string | null;
}

export async function listActivity(db: Queryable, limit = 30): Promise<ActivityItem[]> {
  const r = await db.query<ActivityItem>(
    `SELECT * FROM (
       SELECT ('incident.' || e.kind)::text AS type, e.created_at AS at, m.id AS "monitorId", m.name AS "monitorName",
              i.id AS "incidentId", NULL::bigint AS "driftId", i.title AS title, (e.details->>'to')::text AS detail
         FROM incident_events e JOIN incidents i ON i.id = e.incident_id JOIN monitors m ON m.id = i.monitor_id
       UNION ALL
       SELECT 'drift.detected', d.first_seen_at, m.id, m.name, NULL, d.id,
              CASE WHEN d.severity = 'breaking' THEN 'Breaking schema change' ELSE 'Non-breaking schema change' END,
              jsonb_array_length(d.changes)::text
         FROM schema_drifts d JOIN monitors m ON m.id = d.monitor_id
       UNION ALL
       SELECT 'alert.' || n.status,
              COALESCE(n.delivered_at, (SELECT max(a.attempted_at) FROM notification_attempts a WHERE a.notification_id = n.id)),
              m.id, m.name, n.incident_id, NULL, c.name, n.event
         FROM notifications n
         JOIN notification_channels c ON c.id = n.channel_id
         JOIN incidents i ON i.id = n.incident_id
         JOIN monitors m ON m.id = i.monitor_id
        WHERE n.status IN ('delivered', 'failed')
       UNION ALL
       SELECT 'maintenance.started', w.starts_at, w.monitor_id, m.name, NULL, NULL, w.reason, NULL
         FROM maintenance_windows w LEFT JOIN monitors m ON m.id = w.monitor_id
        WHERE w.starts_at <= now()
       UNION ALL
       SELECT 'monitor.created', m.created_at, m.id, m.name, NULL, NULL, NULL, NULL FROM monitors m
       UNION ALL
       SELECT 'observer.gap', g.ended_at, NULL, NULL, NULL, NULL, g.source,
              round(extract(epoch FROM g.ended_at - g.started_at))::bigint::text
         FROM observation_gaps g
       UNION ALL
       SELECT 'deprecation.announced', n.first_seen_at, m.id, m.name, NULL, NULL, n.notice->>'link', n.notice->>'sunset'
         FROM deprecation_notices n JOIN monitors m ON m.id = n.monitor_id
       UNION ALL
       SELECT 'value_drift.detected', v.first_seen_at, m.id, m.name, NULL, NULL, v.path, v.kind
         FROM value_drifts v JOIN monitors m ON m.id = v.monitor_id
     ) a
     WHERE a.at IS NOT NULL
     ORDER BY a.at DESC, a.type
     LIMIT $1`,
    [Math.min(Math.max(limit, 1), 100)],
  );
  return r.rows;
}
