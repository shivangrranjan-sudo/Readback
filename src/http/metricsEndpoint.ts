import type { AppContext } from "../context.ts";
import { gauge, metrics } from "../lib/metrics.ts";

/** Render all metrics: process-local instruments + DB-derived gauges. */
export async function renderMetrics(ctx: AppContext): Promise<string> {
  const db = ctx.db;
  const [monitors, incidents, lag, outbox, oldestPending] = await Promise.all([
    db.query<{ enabled: boolean; n: number }>("SELECT enabled, count(*)::int AS n FROM monitors GROUP BY enabled"),
    db.query<{ n: number }>("SELECT count(*)::int AS n FROM incidents WHERE status = 'open'"),
    // How far behind schedule the most overdue, unleased monitor is. Healthy ≈ poll interval.
    db.query<{ lag: number | null }>(
      `SELECT EXTRACT(EPOCH FROM now() - min(next_run_at))::float AS lag FROM monitors
        WHERE enabled AND next_run_at <= now() AND (lease_expires_at IS NULL OR lease_expires_at < now())`,
    ),
    db.query<{ status: string; n: number }>("SELECT status, count(*)::int AS n FROM notifications GROUP BY status"),
    db.query<{ age: number | null }>(
      "SELECT EXTRACT(EPOCH FROM now() - min(created_at))::float AS age FROM notifications WHERE status = 'pending'",
    ),
  ]);

  const byEnabled = (e: boolean) => monitors.rows.find((r) => r.enabled === e)?.n ?? 0;
  const outboxBy = (s: string) => outbox.rows.find((r) => r.status === s)?.n ?? 0;

  return [
    gauge("contractpulse_monitors", "Configured monitors by state", [
      { labels: { state: "enabled" }, value: byEnabled(true) },
      { labels: { state: "disabled" }, value: byEnabled(false) },
    ]),
    gauge("contractpulse_open_incidents", "Currently open incidents", [{ value: incidents.rows[0]?.n ?? 0 }]),
    gauge("contractpulse_scheduler_lag_seconds", "Seconds the most overdue due monitor has been waiting (0 when none)", [
      { value: Math.max(0, lag.rows[0]?.lag ?? 0) },
    ]),
    gauge("contractpulse_notifications", "Outbox notifications by status", [
      { labels: { status: "pending" }, value: outboxBy("pending") },
      { labels: { status: "delivered" }, value: outboxBy("delivered") },
      { labels: { status: "failed" }, value: outboxBy("failed") },
    ]),
    gauge("contractpulse_oldest_pending_notification_seconds", "Age of the oldest undelivered notification", [
      { value: oldestPending.rows[0]?.age ?? 0 },
    ]),
    metrics.checksTotal.render(),
    metrics.checkDuration.render(),
    metrics.webhookDeliveries.render(),
    metrics.httpRequests.render(),
    metrics.httpDuration.render(),
    "",
  ].join("\n");
}
