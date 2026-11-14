import { randomBytes } from "node:crypto";
import type { AppContext } from "../context.ts";
import { notFound } from "../lib/errors.ts";
import { checkDestination } from "../monitors/monitorService.ts";
import { encryptSecret } from "../security/secrets.ts";
import type { ChannelKind } from "./format.ts";

// A permanent format identifier bound into stored ciphertexts (see AUTH_PURPOSE); never rename it.
export const WEBHOOK_SECRET_PURPOSE = "contractpulse:webhook-signing-secret";

export interface Channel {
  id: number;
  name: string;
  kind: ChannelKind;
  url: string;
  enabled: boolean;
  createdAt: Date;
}

interface ChannelRow {
  id: number;
  name: string;
  kind: ChannelKind;
  url: string;
  enabled: boolean;
  created_at: Date;
}

const mapChannel = (r: ChannelRow): Channel => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  url: r.url,
  enabled: r.enabled,
  createdAt: r.created_at,
});

/**
 * Create a webhook channel. The signing secret is returned exactly once, at
 * creation; afterwards only its encrypted form exists.
 */
export async function createChannel(
  ctx: AppContext,
  input: { name: string; url: string; kind?: ChannelKind; enabled?: boolean },
): Promise<{ channel: Channel; signingSecret: string }> {
  const url = await checkDestination(ctx, input.url);
  const signingSecret = `whsec_${randomBytes(24).toString("base64url")}`;
  const r = await ctx.db.query<ChannelRow>(
    `INSERT INTO notification_channels (name, kind, url, secret_encrypted, enabled)
     VALUES ($1, $5, $2, $3, $4) RETURNING id, name, kind, url, enabled, created_at`,
    [input.name, url, encryptSecret(ctx.keyRing, signingSecret, WEBHOOK_SECRET_PURPOSE), input.enabled ?? true, input.kind ?? "webhook"],
  );
  return { channel: mapChannel(r.rows[0]!), signingSecret };
}

export async function listChannels(ctx: AppContext): Promise<Channel[]> {
  const r = await ctx.db.query<ChannelRow>("SELECT id, name, kind, url, enabled, created_at FROM notification_channels ORDER BY id");
  return r.rows.map(mapChannel);
}

export async function setChannelEnabled(ctx: AppContext, id: number, enabled: boolean): Promise<Channel> {
  const r = await ctx.db.query<ChannelRow>(
    "UPDATE notification_channels SET enabled = $2 WHERE id = $1 RETURNING id, name, kind, url, enabled, created_at",
    [id, enabled],
  );
  if (!r.rows[0]) throw notFound("Notification channel");
  return mapChannel(r.rows[0]);
}

export async function deleteChannel(ctx: AppContext, id: number): Promise<void> {
  const r = await ctx.db.query("DELETE FROM notification_channels WHERE id = $1", [id]);
  if (r.rowCount === 0) throw notFound("Notification channel");
}

export async function listDeliveries(ctx: AppContext, limit = 100) {
  const r = await ctx.db.query(
    `SELECT n.id, n.channel_id AS "channelId", c.name AS "channelName", n.incident_id AS "incidentId", n.event, n.status,
            n.attempts, n.last_error AS "lastError", n.next_attempt_at AS "nextAttemptAt", n.created_at AS "createdAt",
            n.delivered_at AS "deliveredAt",
            COALESCE((SELECT json_agg(json_build_object('attempt', a.attempt_number, 'httpStatus', a.http_status,
                       'error', a.error, 'durationMs', a.duration_ms, 'at', a.attempted_at) ORDER BY a.id)
                        FROM notification_attempts a WHERE a.notification_id = n.id), '[]'::json) AS attempts_log
       FROM notifications n JOIN notification_channels c ON c.id = n.channel_id
      ORDER BY n.id DESC LIMIT $1`,
    [Math.min(limit, 500)],
  );
  return r.rows;
}
