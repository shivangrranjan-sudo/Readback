import { api, type DashboardMonitor } from "../api.ts";
import { ErrorBox, humanize, StatusBadge, timeAgo, useData } from "../lib.tsx";

export function Overview() {
  const [data, error] = useData(() => api<{ monitors: DashboardMonitor[] }>("GET", "/api/dashboard"), [], 5000);
  const monitors = data?.monitors ?? [];
  const failing = monitors.filter((m) => m.openIncident).length;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Monitors</h1>
          <div className="sub">
            {data ? `${monitors.length} monitor${monitors.length === 1 ? "" : "s"} · ${failing} with open incidents` : "Loading…"}
          </div>
        </div>
        <div className="spacer" />
        <a className="btn" href="#/monitors/new" style={{ background: "var(--accent)", color: "var(--accent-ink)", borderColor: "var(--accent)" }}>
          New monitor
        </a>
      </div>
      <ErrorBox error={error} />
      {data && monitors.length === 0 && (
        <div className="card empty-state">
          <p>No monitors yet.</p>
          <p className="small">Create one, or run <code>npm run demo</code> to set up the demo API walkthrough.</p>
        </div>
      )}
      <div className="grid cols-2">
        {monitors.map((m) => {
          const strip = [...Array(Math.max(0, 30 - m.recentStatuses.length)).fill("empty"), ...m.recentStatuses];
          return (
            <a key={m.id} href={`#/monitors/${m.id}`} className="card monitor-card">
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name}</strong>
                {m.enabled ? <StatusBadge status={m.lastStatus} /> : <StatusBadge status="disabled" label="Paused" />}
              </div>
              <div className="url"><span className="pill">{m.method}</span> {m.url}</div>
              <div className="strip" role="img" aria-label={`Last ${m.recentStatuses.length} check results`}>
                {strip.map((s, i) => <span key={i} className={s} title={s === "empty" ? "" : s} />)}
              </div>
              <div className="row small muted" style={{ gap: 12 }}>
                <span>{m.lastLatencyMs !== null ? `${m.lastLatencyMs} ms` : "—"}</span>
                <span>checked {timeAgo(m.lastCheckedAt)}</span>
                <span>every {m.intervalSeconds >= 60 ? `${Math.round(m.intervalSeconds / 60)}m` : `${m.intervalSeconds}s`}</span>
                {m.hasSpec && <span className="pill">OpenAPI</span>}
                {m.baselineStatus && <span className="pill">baseline {m.baselineStatus}</span>}
                {m.openDrifts > 0 && <span className="pill">{m.openDrifts} drift{m.openDrifts > 1 ? "s" : ""} to review</span>}
                {m.inMaintenance && <span className="pill">🛠 in maintenance</span>}
              </div>
              {m.openIncident && (
                <div className="row small">
                  <StatusBadge status="open" label="Incident" />
                  <span>{m.openIncident.title}</span>
                  <span className="muted">· {humanize(m.openIncident.category)} · since {timeAgo(m.openIncident.openedAt)}</span>
                </div>
              )}
            </a>
          );
        })}
      </div>
    </div>
  );
}
