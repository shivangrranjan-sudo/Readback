/**
 * Delivers queued notifications (see outbox.ts) to webhook endpoints.
 *
 * - Claims due rows with FOR UPDATE SKIP LOCKED plus a short lease, so several
 *   dispatcher instances can run without double-sending.
 * - Signs each payload with HMAC-SHA256 so receivers can verify authenticity
 *   (Stripe-style: `t=<unix ts>,v1=<hex hmac of "<ts>.<body>">`).
 * - Sends a stable delivery id header so receivers can de-duplicate the rare
 *   duplicate caused by a crash between "sent" and "recorded as sent".
 * - Retries with exponential backoff + jitter, records every attempt, and
 *   gives up after MAX_ATTEMPTS (status "failed").
 * - Webhook URLs go through the same SSRF-safe HTTP client as monitor checks.
 */
import { createHmac } from "node:crypto";
import type { AppContext } from "../context.ts";
import { redactString } from "../lib/logger.ts";
import { httpRequest, RequestError } from "../monitoring/httpClient.ts";
import { decryptSecret } from "../security/secrets.ts";
import { WEBHOOK_SECRET_PURPOSE } from "./channelService.ts";
import { metrics } from "../lib/metrics.ts";
import { formatDelivery, type ChannelKind, type NotificationPayload } from "./format.ts";

export const MAX_ATTEMPTS = 8;
const BASE_DELAY_S = 10;
const MAX_DELAY_S = 3600;
const DELIVERY_TIMEOUT_MS = 10_000;

export function signPayload(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** "Equal jitter": half the exponential delay is fixed, half is random. */
export function retryDelaySeconds(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(MAX_DELAY_S, BASE_DELAY_S * 2 ** (attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

interface ClaimedRow {
  id: number;
  event: string;
  payload: unknown;
  attempts: number;
  url: string;
  kind: ChannelKind;
  secret_encrypted: string;
}

/** Deliver up to `batchSize` due notifications. Returns how many were attempted. */
export async function dispatchDueNotifications(ctx: AppContext, batchSize = 10): Promise<number> {
  const claimed = await ctx.db.query<ClaimedRow>(
    `WITH due AS (
       SELECT n.id FROM notifications n
        WHERE n.status = 'pending' AND n.next_attempt_at <= now()
          AND (n.lease_expires_at IS NULL OR n.lease_expires_at < now())
        ORDER BY n.next_attempt_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED)
     UPDATE notifications n SET lease_expires_at = now() + interval '60 seconds'
       FROM due, notification_channels c
      WHERE n.id = due.id AND c.id = n.channel_id
     RETURNING n.id, n.event, n.payload, n.attempts, c.url, c.kind, c.secret_encrypted`,
    [batchSize],
  );
  await Promise.all(claimed.rows.map((row) => deliver(ctx, row)));
  return claimed.rows.length;
}

async function deliver(ctx: AppContext, row: ClaimedRow): Promise<void> {
  const attempt = row.attempts + 1;
  const body = formatDelivery(row.kind, row.payload as NotificationPayload, { deliveryId: row.id, sentAt: new Date().toISOString() });
  const started = Date.now();
  let httpStatus: number | null = null;
  let error: string | null = null;

  try {
    const secret = decryptSecret(ctx.keyRing, row.secret_encrypted, WEBHOOK_SECRET_PURPOSE);
    const ts = Math.floor(Date.now() / 1000);
    const res = await (ctx.httpRequest ?? httpRequest)({
      url: row.url,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-readback-event": row.event,
        "x-readback-delivery": String(row.id),
        "x-readback-signature": signPayload(secret, ts, body),
      },
      body,
      timeoutMs: DELIVERY_TIMEOUT_MS,
      maxResponseBytes: 64 * 1024,
      maxRedirects: 0,
      policy: ctx.policy,
    });
    httpStatus = res.status;
    if (res.status < 200 || res.status >= 300) error = `Webhook responded with HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof RequestError ? `${err.kind}: ${err.message}` : (err as Error).message;
  }
  const durationMs = Date.now() - started;
  error = error ? redactString(error).slice(0, 500) : null;

  await ctx.db.transaction(async (tx) => {
    await tx.query(
      "INSERT INTO notification_attempts (notification_id, attempt_number, http_status, error, duration_ms) VALUES ($1, $2, $3, $4, $5)",
      [row.id, attempt, httpStatus, error, durationMs],
    );
    if (!error) {
      await tx.query(
        "UPDATE notifications SET status = 'delivered', attempts = $2, delivered_at = now(), last_error = NULL, lease_expires_at = NULL WHERE id = $1",
        [row.id, attempt],
      );
    } else if (attempt >= MAX_ATTEMPTS) {
      await tx.query(
        "UPDATE notifications SET status = 'failed', attempts = $2, last_error = $3, lease_expires_at = NULL WHERE id = $1",
        [row.id, attempt, error],
      );
    } else {
      await tx.query(
        `UPDATE notifications SET attempts = $2, last_error = $3, lease_expires_at = NULL,
                next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
        [row.id, attempt, error, retryDelaySeconds(attempt)],
      );
    }
  });

  metrics.webhookDeliveries.inc({ outcome: !error ? "delivered" : attempt >= MAX_ATTEMPTS ? "gave_up" : "retry_scheduled" });
  if (error) ctx.logger.warn("webhook delivery failed", { notificationId: row.id, attempt, error });
  else ctx.logger.info("webhook delivered", { notificationId: row.id, attempt, httpStatus });
}
