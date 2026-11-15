/**
 * Transactional outbox for incident notifications.
 *
 * Notifications are written in the SAME transaction that opens/resolves the
 * incident. So either both the state change and "we owe someone an alert" are
 * committed, or neither is: no lost alerts if the process crashes right after
 * committing, and no alerts for state changes that rolled back. Delivery
 * happens later in the dispatcher, with retries.
 *
 * The UNIQUE (channel_id, incident_id, event) constraint means each incident
 * transition can produce at most one notification per channel.
 */
import type { Queryable } from "../db/database.ts";
import { redactString } from "../lib/logger.ts";

export type NotificationEvent = "incident.opened" | "incident.resolved";

export async function enqueueIncidentNotifications(
  tx: Queryable,
  event: NotificationEvent,
  incident: { id: number; status: string; category: string; title: string; failureCount: number; openedAt: Date; resolvedAt: Date | null },
  monitor: { id: number; name: string; url: string },
  check: {
    id: number;
    status: string;
    failureKind: string | null;
    errorMessage: string | null;
    httpStatus: number | null;
    latencyMs: number | null;
    diagnosis?: { verdict: string; summary: string } | null;
  },
): Promise<number> {
  const payload = {
    event,
    incident: {
      id: incident.id,
      status: incident.status,
      category: incident.category,
      title: incident.title,
      failureCount: incident.failureCount,
      openedAt: incident.openedAt,
      resolvedAt: incident.resolvedAt,
    },
    // Query strings can carry API keys; never forward them in alerts.
    monitor: { id: monitor.id, name: monitor.name, url: redactString(monitor.url) },
    check: {
      id: check.id,
      status: check.status,
      failureKind: check.failureKind,
      errorMessage: check.errorMessage,
      httpStatus: check.httpStatus,
      latencyMs: check.latencyMs,
      // "Is it me or them?": a verdict and one sentence, never response content.
      diagnosis: check.diagnosis ?? null,
    },
  };
  const r = await tx.query(
    `INSERT INTO notifications (channel_id, incident_id, event, payload)
     SELECT id, $1, $2, $3::jsonb FROM notification_channels WHERE enabled
     ON CONFLICT (channel_id, incident_id, event) DO NOTHING`,
    [incident.id, event, JSON.stringify(payload)],
  );
  return r.rowCount;
}
