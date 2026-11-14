import { useEffect, useState } from "react";
import { duration, ErrorBox, fmtTime, timeAgo } from "../lib.tsx";
import { ThemeToggle } from "../theme.tsx";

type PublicState = "operational" | "degraded" | "down" | "maintenance" | "unknown";

interface StatusData {
  generatedAt: string;
  days: number;
  overall: PublicState;
  monitors: {
    name: string;
    state: PublicState;
    uptimePercent: number | null;
    lastCheckedAt: string | null;
    incident: { title: string; since: string } | null;
    daily: { date: string; uptimePercent: number | null }[];
  }[];
  recentIncidents: { monitor: string; title: string; openedAt: string; resolvedAt: string | null }[];
}

const STATE_LABEL: Record<PublicState, string> = {
  operational: "Operational",
  degraded: "Degraded",
  down: "Outage",
  maintenance: "Under maintenance",
  unknown: "No data yet",
};

const OVERALL_LABEL: Record<PublicState, string> = {
  operational: "All systems operational",
  degraded: "Some systems are degraded",
  down: "Some systems are experiencing an outage",
  maintenance: "Scheduled maintenance in progress",
  unknown: "No data yet",
};

/** Same icon + label + color rule as the rest of the dashboard: never color alone. */
function StateBadge({ state, label }: { state: PublicState; label?: string }) {
  const cls = state === "operational" ? "passed" : state === "down" ? "failed" : state === "unknown" ? "unknown" : "degraded";
  const icon =
    state === "operational" ? <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    : state === "down" ? <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    : state === "unknown" ? <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
    : <path d="M8 2.5l6 11H2z M8 6.5v3.2 M8 11.6v.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />;
  return (
    <span className={`status ${cls}`}>
      <svg viewBox="0 0 16 16" aria-hidden="true">{icon}</svg>
      {label ?? STATE_LABEL[state]}
    </span>
  );
}

const dayClass = (u: number | null) => (u === null ? "empty" : u >= 99.5 ? "passed" : u >= 95 ? "degraded" : "failed");

async function loadStatus(): Promise<StatusData> {
  const res = await fetch("/public/status");
  if (res.status === 404) throw new Error("The public status page is not enabled on this server (set PUBLIC_STATUS_PAGE=true).");
  if (!res.ok) throw new Error(`Could not load status (HTTP ${res.status})`);
  return res.json();
}

/** Public, read-only status page. Needs no sign-in and shows no configuration. */
export function StatusPage() {
  const data = useStatus();
  return (
    <div className="shell status-shell">
      <div className="page-head">
        <div>
          <h1>Service status</h1>
          <div className="sub">{data.value ? `Updated ${timeAgo(data.value.generatedAt)}` : "Loading…"}</div>
        </div>
        <div className="spacer" />
        <ThemeToggle />
      </div>
      <ErrorBox error={data.error} />
      {data.value && (
        <div className="stack">
          <div className="banner"><StateBadge state={data.value.overall} label={OVERALL_LABEL[data.value.overall]} /></div>

          {data.value.monitors.length === 0 && <div className="card empty-state"><p>Nothing is being monitored yet.</p></div>}
          {data.value.monitors.map((m, i) => (
            <div key={i} className="card stack" style={{ gap: 8 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>{m.name}</strong>
                <StateBadge state={m.state} />
              </div>
              {m.incident && <div className="small">{m.incident.title} <span className="muted">· since {fmtTime(m.incident.since)}</span></div>}
              <div className="strip" role="img" aria-label={`Daily uptime for the last ${data.value!.days} days`}>
                {m.daily.map((d) => (
                  <span key={d.date} className={dayClass(d.uptimePercent)} title={`${d.date}: ${d.uptimePercent === null ? "no data" : `${d.uptimePercent}% uptime`}`} />
                ))}
              </div>
              <div className="row small muted" style={{ justifyContent: "space-between" }}>
                <span>{data.value!.days} days ago</span>
                <span>{m.uptimePercent === null ? "No uptime data yet" : `${m.uptimePercent}% uptime`}</span>
                <span>Today</span>
              </div>
            </div>
          ))}

          <div className="card">
            <h2>Recent incidents</h2>
            {data.value.recentIncidents.length === 0 && <div className="muted">No incidents in the last 14 days.</div>}
            {data.value.recentIncidents.map((x, i) => (
              <div key={i} className="row" style={{ borderTop: i ? "1px solid var(--border)" : undefined, padding: "8px 0", justifyContent: "space-between" }}>
                <span><strong>{x.monitor}</strong> · {x.title}</span>
                <span className="small muted">
                  {fmtTime(x.openedAt)} · {x.resolvedAt ? `resolved after ${duration(x.openedAt, x.resolvedAt)}` : "ongoing"}
                </span>
              </div>
            ))}
          </div>
          <div className="small muted">Uptime counts checks that returned a correct response; scheduled maintenance is excluded. Days are UTC.</div>
        </div>
      )}
    </div>
  );
}

/** Plain 30s polling: the live stream needs an API token, which visitors don't have. */
function useStatus(): { value: StatusData | null; error: Error | null } {
  const [state, setState] = useState<{ value: StatusData | null; error: Error | null }>({ value: null, error: null });
  useEffect(() => {
    let active = true;
    const load = () =>
      loadStatus().then(
        (value) => active && setState({ value, error: null }),
        // Keep showing the last good data if a refresh fails.
        (error: Error) => active && setState((prev) => ({ value: prev.value, error })),
      );
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, []);
  return state;
}
