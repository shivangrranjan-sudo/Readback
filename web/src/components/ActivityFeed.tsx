import { api, type ActivityItem } from "../api.ts";
import { humanize, Skeleton, spanText, timeAgo, useData } from "../lib.tsx";

type Tone = "critical" | "good" | "warning" | "accent" | "neutral";

/** How each kind of event reads in the feed: tone of the dot, a sentence, and where clicking goes. */
function describe(item: ActivityItem): { tone: Tone; text: string; href: string | null } {
  const monitor = item.monitorName ?? "All monitors";
  const monitorHref = item.monitorId ? `#/monitors/${item.monitorId}` : null;
  const incidentHref = item.incidentId ? `#/incidents/${item.incidentId}` : monitorHref;
  switch (item.type) {
    case "incident.opened":
      return { tone: "critical", text: `Incident opened: ${item.title ?? "monitor failing"}`, href: incidentHref };
    case "incident.resolved":
      return { tone: "good", text: "Incident resolved", href: incidentHref };
    case "incident.category_changed":
      return { tone: "warning", text: `Incident is now ${humanize(item.detail) || "a different problem"}`, href: incidentHref };
    case "drift.detected": {
      const n = Number(item.detail);
      const count = Number.isFinite(n) && n > 1 ? ` (${n} changes)` : "";
      return { tone: item.title?.startsWith("Breaking") ? "critical" : "warning", text: `${item.title ?? "Schema change"}${count}`, href: monitorHref };
    }
    case "alert.delivered":
      return { tone: "accent", text: `Alert sent to ${item.title ?? "a channel"}`, href: "#/notifications" };
    case "alert.failed":
      return { tone: "critical", text: `Alert to ${item.title ?? "a channel"} failed`, href: "#/notifications" };
    case "maintenance.started":
      return { tone: "neutral", text: `Maintenance started${item.title ? `: ${item.title}` : ""}`, href: "#/maintenance" };
    case "monitor.created":
      return { tone: "neutral", text: "Monitor created", href: monitorHref };
    case "deprecation.announced": {
      const date = item.detail ? new Date(item.detail).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : null;
      return { tone: "warning", text: date ? `Announced it stops working on ${date}` : "Marked as deprecated by the API", href: monitorHref };
    }
    case "value_drift.detected":
      return { tone: "warning", text: `${item.title ?? "A field"} started arriving ${item.detail === "became_null" ? "null" : "empty"}`, href: monitorHref };
    case "observer.gap": {
      const secs = Number(item.detail);
      const length = Number.isFinite(secs) ? ` for ${spanText(secs)}` : "";
      return { tone: "warning", text: `Readback wasn't running${length}; nothing was checked`, href: "#/system" };
    }
    default:
      return { tone: "neutral", text: humanize(item.type), href: monitor ? monitorHref : null };
  }
}

/** "Recent activity": incidents, drifts, alerts and maintenance in one timeline. */
export function ActivityFeed({ limit = 25 }: { limit?: number }) {
  // Live updates refresh this as soon as anything changes; 15s is only the fallback.
  const [data, error] = useData(() => api<{ items: ActivityItem[] }>("GET", `/api/activity?limit=${limit}`), [limit], 15000);

  return (
    <section className="card activity" aria-labelledby="activity-title">
      <div className="card-title-row">
        <h2 id="activity-title">Recent activity</h2>
        <span className="live-dot" title="Updates live">Live</span>
      </div>
      {error && <div className="small muted">Could not load activity.</div>}
      {!data && !error && (
        <div className="stack" style={{ gap: 12 }}>
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} height={32} />)}
        </div>
      )}
      {data && data.items.length === 0 && (
        <div className="small muted">Nothing has happened yet. Incidents, schema changes, alerts and maintenance will appear here as they occur.</div>
      )}
      {data && data.items.length > 0 && (
        <ol className="activity-list">
          {data.items.map((item, i) => {
            const d = describe(item);
            const body = (
              <>
                <span className={`activity-dot ${d.tone}`} aria-hidden="true" />
                <span className="activity-text">
                  <span>{d.text}</span>
                  <span className="activity-meta"><span>{item.monitorName ?? (item.type === "observer.gap" ? "Readback" : "All monitors")}</span><span>{timeAgo(item.at)}</span></span>
                </span>
              </>
            );
            return (
              <li key={`${item.type}-${item.at}-${i}`}>
                {d.href ? <a className="activity-item" href={d.href}>{body}</a> : <div className="activity-item">{body}</div>}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
