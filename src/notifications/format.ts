/**
 * Turns a neutral incident notification into the body each kind of channel
 * expects. Pure functions, so the exact output is unit-tested.
 *
 *  - webhook: the event JSON as-is (plus delivery metadata), for receivers
 *    you write yourself. Signed with HMAC.
 *  - slack:   Slack "incoming webhook" format ({ text, attachments }).
 *  - discord: Discord webhook format ({ content, embeds }).
 *
 * Text that originates from monitored systems (monitor names, error
 * messages) is escaped for the target's markup so it cannot forge mentions
 * (@everyone, <!channel>) or links in someone's chat.
 */
export type ChannelKind = "webhook" | "slack" | "discord";
export const CHANNEL_KINDS = ["webhook", "slack", "discord"] as const;

export interface NotificationPayload {
  event: "incident.opened" | "incident.resolved";
  incident: { id: number; status: string; category: string; title: string; failureCount: number; openedAt: string; resolvedAt: string | null };
  monitor: { id: number; name: string; url: string };
  check: {
    id: number;
    status: string;
    failureKind: string | null;
    errorMessage: string | null;
    httpStatus: number | null;
    latencyMs: number | null;
    /** Absent in payloads queued before diagnosis existed. */
    diagnosis?: { verdict: string; summary: string } | null;
  };
}

const RED = 0xd92d20;
const GREEN = 0x12a150;
const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const humanize = (s: string) => s.replace(/_/g, " ");

/** Slack treats &, < and > as control characters (<!channel>, <@U123>, <url|text>). */
export const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Neutralise Discord markdown and mentions (a zero-width space after @ breaks @everyone/@here). */
export const escapeDiscord = (s: string) => s.replace(/([\\*_~`|>\[\]()])/g, "\\$1").replace(/@/g, "@\u200b");

function facts(p: NotificationPayload): [string, string][] {
  const rows: [string, string][] = [
    ["Monitor", p.monitor.name],
    ["Endpoint", p.monitor.url],
    ["Category", humanize(p.incident.category)],
  ];
  if (p.event === "incident.opened") {
    if (p.check.httpStatus !== null) rows.push(["HTTP status", String(p.check.httpStatus)]);
    if (p.check.errorMessage) rows.push(["Detail", truncate(p.check.errorMessage, 300)]);
    if (p.check.diagnosis) rows.push(["Likely cause", truncate(p.check.diagnosis.summary, 300)]);
  } else {
    rows.push(["Failed checks", String(p.incident.failureCount)]);
    if (p.incident.resolvedAt) rows.push(["Duration", duration(p.incident.openedAt, p.incident.resolvedAt)]);
  }
  return rows;
}

export function duration(fromIso: string, toIso: string): string {
  const s = Math.max(0, Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const headline = (p: NotificationPayload) =>
  p.event === "incident.opened" ? `Incident #${p.incident.id} opened: ${p.incident.title}` : `Incident #${p.incident.id} resolved: ${p.incident.title}`;

export function formatSlack(p: NotificationPayload): object {
  const opened = p.event === "incident.opened";
  return {
    text: `${opened ? ":red_circle:" : ":large_green_circle:"} ${escapeSlack(headline(p))}`,
    attachments: [
      {
        color: opened ? "#d92d20" : "#12a150",
        fields: facts(p).map(([title, value]) => ({ title, value: escapeSlack(value), short: value.length <= 40 })),
        footer: "Readback",
        ts: Math.floor(new Date(opened ? p.incident.openedAt : (p.incident.resolvedAt ?? p.incident.openedAt)).getTime() / 1000),
      },
    ],
  };
}

export function formatDiscord(p: NotificationPayload): object {
  const opened = p.event === "incident.opened";
  return {
    // No mentions are ever allowed to fire from alert content.
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: truncate(`${opened ? "🔴" : "🟢"} ${escapeDiscord(headline(p))}`, 256),
        color: opened ? RED : GREEN,
        fields: facts(p).map(([name, value]) => ({ name, value: truncate(escapeDiscord(value), 1024), inline: value.length <= 40 })),
        footer: { text: "Readback" },
        timestamp: opened ? p.incident.openedAt : (p.incident.resolvedAt ?? p.incident.openedAt),
      },
    ],
  };
}

/** The request body for a delivery, as a JSON string. */
export function formatDelivery(kind: ChannelKind, payload: NotificationPayload, meta: { deliveryId: number; sentAt: string }): string {
  if (kind === "slack") return JSON.stringify(formatSlack(payload));
  if (kind === "discord") return JSON.stringify(formatDiscord(payload));
  return JSON.stringify({ ...payload, ...meta });
}
