import { useState } from "react";
import { api, type CheckDetail, type CheckSummary, type Incident } from "../api.ts";
import { CheckView } from "../components/CheckView.tsx";
import { AnalysisPanel } from "../components/AnalysisPanel.tsx";
import { duration, ErrorBox, fmtTime, humanize, StatusBadge, useData } from "../lib.tsx";
import { IncidentTable } from "./MonitorDetail.tsx";

export function IncidentList() {
  const [filter, setFilter] = useState<"" | "open" | "resolved">("");
  const [data, error] = useData(() => api<{ incidents: Incident[] }>("GET", `/api/incidents${filter ? `?status=${filter}` : ""}`), [filter], 5000);
  return (
    <div>
      <div className="page-head">
        <h1>Incidents</h1>
        <div className="spacer" />
        <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} style={{ width: "auto" }}>
          <option value="">All</option>
          <option value="open">Open</option>
          <option value="resolved">Resolved</option>
        </select>
      </div>
      <ErrorBox error={error} />
      {data && data.incidents.length === 0 ? (
        <div className="card empty-state">No incidents. 🎉</div>
      ) : (
        data && <IncidentTable incidents={data.incidents} showMonitor />
      )}
    </div>
  );
}

interface IncidentDetailResponse {
  incident: Incident & { firstCheckId: number | null; resolvingCheckId: number | null };
  events: { id: number; kind: string; checkId: number | null; details: Record<string, unknown>; createdAt: string }[];
  evidence: CheckSummary[];
  notifications: { id: number; event: string; status: string; attempts: number; lastError: string | null; deliveredAt: string | null; channelName: string }[];
}

export function IncidentDetail({ id }: { id: number }) {
  const [data, error] = useData(() => api<IncidentDetailResponse>("GET", `/api/incidents/${id}`), [id], 5000);
  const [checkId, setCheckId] = useState<number | null>(null);
  const shown = checkId ?? data?.incident.firstCheckId ?? null;
  const [check] = useData(() => (shown ? api<{ check: CheckDetail }>("GET", `/api/checks/${shown}`) : Promise.resolve(null)), [shown]);

  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="muted">Loading…</div>;
  const { incident: i } = data;

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="row"><h1>Incident #{i.id}</h1><StatusBadge status={i.status} /></div>
          <div className="sub">{i.title} · <a href={`#/monitors/${i.monitorId}`}>{i.monitorName}</a></div>
        </div>
      </div>
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        <div className="stack">
          <div className="card">
            <dl className="kv">
              <dt>Category</dt><dd>{humanize(i.category)}</dd>
              <dt>Opened</dt><dd>{fmtTime(i.openedAt)}</dd>
              <dt>Resolved</dt><dd>{fmtTime(i.resolvedAt)}</dd>
              <dt>Duration</dt><dd>{duration(i.openedAt, i.resolvedAt)}{i.status === "open" ? " (ongoing)" : ""}</dd>
              <dt>Failed checks</dt><dd>{i.failureCount}</dd>
            </dl>
          </div>
          <AnalysisPanel incidentId={i.id} onSelectCheck={setCheckId} />
          <div className="card">
            <h2>Timeline</h2>
            <ul className="timeline">
              {data.events.map((e) => (
                <li key={e.id} className={e.kind}>
                  <strong>{humanize(e.kind)}</strong> <span className="muted small">{fmtTime(e.createdAt)}</span>
                  {e.checkId && <> · <button className="link small" onClick={() => setCheckId(e.checkId)}>check #{e.checkId}</button></>}
                  {e.kind === "category_changed" && <div className="small">{humanize(String(e.details.from))} → {humanize(String(e.details.to))}</div>}
                  {typeof e.details.error === "string" && <div className="small muted">{e.details.error}</div>}
                </li>
              ))}
            </ul>
          </div>
          <div className="card">
            <h2>Notifications</h2>
            {data.notifications.length === 0 && <div className="muted small">No notification channels were configured.</div>}
            {data.notifications.map((n) => (
              <div key={n.id} className="row small" style={{ padding: "3px 0" }}>
                <StatusBadge status={n.status === "delivered" ? "passed" : n.status === "failed" ? "failed" : "degraded"} label={n.status} />
                <code>{n.event}</code> → {n.channelName} <span className="muted">({n.attempts} attempt{n.attempts === 1 ? "" : "s"})</span>
                {n.lastError && <span className="muted">· {n.lastError}</span>}
              </div>
            ))}
          </div>
          <div className="card table-wrap" style={{ padding: 0 }}>
            <table>
              <thead><tr><th>Evidence</th><th>Result</th><th>HTTP</th><th>When</th></tr></thead>
              <tbody>
                {data.evidence.map((c) => (
                  <tr key={c.id} className={`clickable ${c.id === shown ? "selected" : ""}`} onClick={() => setCheckId(c.id)}>
                    <td>#{c.id}</td>
                    <td><StatusBadge status={c.status} />{c.failureKind && <div className="small muted">{humanize(c.failureKind)}</div>}</td>
                    <td>{c.httpStatus ?? "—"}</td>
                    <td className="small">{fmtTime(c.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="card">{check?.check ? <CheckView check={check.check} /> : <span className="muted">Select a check</span>}</div>
      </div>
    </div>
  );
}
