import type { Queryable } from "../db/database.ts";
import { notFound } from "../lib/errors.ts";
import type { CheckStatus, FailureKind } from "../monitoring/checkRunner.ts";
import { enqueueIncidentNotifications } from "../notifications/outbox.ts";
import { gapsBetween } from "../monitoring/coverage.ts";
import { decideIncidentTransition, incidentTitle, type IncidentAction } from "./transitions.ts";

export interface Incident {
  id: number;
  monitorId: number;
  status: "open" | "resolved";
  category: string;
  title: string;
  failureCount: number;
  firstCheckId: number | null;
  lastFailureCheckId: number | null;
  resolvingCheckId: number | null;
  openedAt: Date;
  resolvedAt: Date | null;
}

interface IncidentRow {
  id: number;
  monitor_id: number;
  status: Incident["status"];
  category: string;
  title: string;
  failure_count: number;
  first_check_id: number | null;
  last_failure_check_id: number | null;
  resolving_check_id: number | null;
  opened_at: Date;
  resolved_at: Date | null;
}

const mapIncident = (r: IncidentRow): Incident => ({
  id: r.id,
  monitorId: r.monitor_id,
  status: r.status,
  category: r.category,
  title: r.title,
  failureCount: r.failure_count,
  firstCheckId: r.first_check_id,
  lastFailureCheckId: r.last_failure_check_id,
  resolvingCheckId: r.resolving_check_id,
  openedAt: r.opened_at,
  resolvedAt: r.resolved_at,
});

export interface CheckSummary {
  id: number;
  status: CheckStatus;
  failureKind: FailureKind | null;
  errorMessage: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  /** Short "is it me or them?" verdict, carried into alerts. */
  diagnosis?: { verdict: string; summary: string } | null;
}

export interface MonitorSummary {
  id: number;
  name: string;
  url: string;
  failureThreshold: number;
  recoveryThreshold: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
}

export interface TransitionResult {
  action: IncidentAction;
  incident: Incident | null;
}

/**
 * Apply one check result to the monitor's incident state.
 *
 * MUST be called inside a transaction in which the caller already holds
 * `SELECT ... FOR UPDATE` on the monitor row; that lock serialises concurrent
 * checks of the same monitor so streak counters and incident state can't
 * interleave. The partial unique index on incidents is a second line of
 * defence: even a buggy caller can't create two open incidents.
 */
export async function applyCheckToIncidents(
  tx: Queryable,
  monitor: MonitorSummary,
  check: CheckSummary,
): Promise<TransitionResult> {
  const openRow = await tx.query<IncidentRow>(
    "SELECT * FROM incidents WHERE monitor_id = $1 AND status = 'open' FOR UPDATE",
    [monitor.id],
  );
  const open = openRow.rows[0] ? mapIncident(openRow.rows[0]) : null;

  const decision = decideIncidentTransition(
    {
      consecutiveFailures: monitor.consecutiveFailures,
      consecutiveSuccesses: monitor.consecutiveSuccesses,
      failureThreshold: monitor.failureThreshold,
      recoveryThreshold: monitor.recoveryThreshold,
      openIncident: open ? { category: open.category } : null,
    },
    check,
  );

  await tx.query(
    `UPDATE monitors SET consecutive_failures = $2, consecutive_successes = $3,
            last_status = $4, last_checked_at = now()
      WHERE id = $1`,
    [monitor.id, decision.consecutiveFailures, decision.consecutiveSuccesses, check.status],
  );

  const action = decision.action;
  switch (action.type) {
    case "none":
      return { action, incident: open };

    case "open": {
      const inserted = await tx.query<IncidentRow>(
        `INSERT INTO incidents (monitor_id, status, category, title, failure_count, first_check_id, last_failure_check_id)
         VALUES ($1, 'open', $2, $3, $4, $5, $5)
         ON CONFLICT (monitor_id) WHERE status = 'open' DO NOTHING
         RETURNING *`,
        [monitor.id, action.category, incidentTitle(action.category), decision.consecutiveFailures, check.id],
      );
      if (!inserted.rows[0]) {
        // Lost a race with another writer: an incident is already open. Treat as continuation.
        return { action: { type: "continue", categoryChangedTo: null }, incident: open };
      }
      const incident = mapIncident(inserted.rows[0]);
      await tx.query(
        "INSERT INTO incident_events (incident_id, kind, check_id, details) VALUES ($1, 'opened', $2, $3::jsonb)",
        [incident.id, check.id, JSON.stringify({ category: action.category, error: check.errorMessage, verdict: check.diagnosis?.verdict ?? null })],
      );
      await enqueueIncidentNotifications(tx, "incident.opened", incident, monitor, check);
      return { action, incident };
    }

    case "continue": {
      const updated = await tx.query<IncidentRow>(
        `UPDATE incidents SET failure_count = failure_count + 1, last_failure_check_id = $2
                ${action.categoryChangedTo ? ", category = $3, title = $4" : ""}
          WHERE id = $1 RETURNING *`,
        action.categoryChangedTo
          ? [open!.id, check.id, action.categoryChangedTo, incidentTitle(action.categoryChangedTo)]
          : [open!.id, check.id],
      );
      if (action.categoryChangedTo) {
        await tx.query(
          "INSERT INTO incident_events (incident_id, kind, check_id, details) VALUES ($1, 'category_changed', $2, $3::jsonb)",
          [open!.id, check.id, JSON.stringify({ from: open!.category, to: action.categoryChangedTo, error: check.errorMessage })],
        );
      }
      return { action, incident: mapIncident(updated.rows[0]!) };
    }

    case "resolve": {
      const updated = await tx.query<IncidentRow>(
        "UPDATE incidents SET status = 'resolved', resolved_at = now(), resolving_check_id = $2 WHERE id = $1 RETURNING *",
        [open!.id, check.id],
      );
      const incident = mapIncident(updated.rows[0]!);
      await tx.query(
        "INSERT INTO incident_events (incident_id, kind, check_id, details) VALUES ($1, 'resolved', $2, $3::jsonb)",
        [incident.id, check.id, JSON.stringify({ failureCount: incident.failureCount })],
      );
      await enqueueIncidentNotifications(tx, "incident.resolved", incident, monitor, check);
      return { action, incident };
    }
  }
}

export async function listIncidents(
  db: Queryable,
  filter: { status?: string; monitorId?: number; limit?: number } = {},
): Promise<(Incident & { monitorName: string })[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    params.push(filter.status);
    where.push(`i.status = $${params.length}`);
  }
  if (filter.monitorId) {
    params.push(filter.monitorId);
    where.push(`i.monitor_id = $${params.length}`);
  }
  params.push(Math.min(filter.limit ?? 100, 500));
  const r = await db.query<IncidentRow & { monitor_name: string }>(
    `SELECT i.*, m.name AS monitor_name FROM incidents i JOIN monitors m ON m.id = i.monitor_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY i.opened_at DESC, i.id DESC LIMIT $${params.length}`,
    params,
  );
  return r.rows.map((row) => ({ ...mapIncident(row), monitorName: row.monitor_name }));
}

export async function getIncidentDetail(db: Queryable, id: number) {
  const r = await db.query<IncidentRow & { monitor_name: string }>(
    "SELECT i.*, m.name AS monitor_name FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.id = $1",
    [id],
  );
  if (!r.rows[0]) throw notFound("Incident");
  const incident = { ...mapIncident(r.rows[0]), monitorName: r.rows[0].monitor_name };

  const events = await db.query(
    "SELECT id, kind, check_id AS \"checkId\", details, created_at AS \"createdAt\" FROM incident_events WHERE incident_id = $1 ORDER BY id",
    [id],
  );
  // Evidence: checks from the one that opened the incident up to the one that
  // resolved it. Selected by id rather than time: the opening check *started*
  // before the incident row was created.
  const evidence = await db.query(
    `SELECT id, status, failure_kind AS "failureKind", error_message AS "errorMessage", http_status AS "httpStatus",
            latency_ms AS "latencyMs", started_at AS "startedAt", diagnosis->>'verdict' AS "verdict", diagnosis->>'evidence' AS "evidence"
       FROM checks
      WHERE monitor_id = $1
        AND id >= COALESCE($2::bigint, 0)
        AND ($3::bigint IS NULL OR id <= $3)
        AND ($2::bigint IS NOT NULL OR started_at >= $4)
      ORDER BY id DESC LIMIT 50`,
    [incident.monitorId, incident.firstCheckId, incident.resolvingCheckId, incident.openedAt],
  );
  const notifications = await db.query(
    `SELECT n.id, n.event, n.status, n.attempts, n.last_error AS "lastError", n.delivered_at AS "deliveredAt",
            c.name AS "channelName"
       FROM notifications n JOIN notification_channels c ON c.id = n.channel_id
      WHERE n.incident_id = $1 ORDER BY n.id`,
    [id],
  );
  // Periods Readback wasn't running, during the incident or just before it
  // opened: the problem may have started (or ended) earlier than recorded.
  const blindSpots = await gapsBetween(
    db,
    new Date(incident.openedAt.getTime() - 10 * 60_000),
    incident.resolvedAt ?? new Date(),
  );
  return { incident, events: events.rows, evidence: evidence.rows, notifications: notifications.rows, blindSpots };
}
