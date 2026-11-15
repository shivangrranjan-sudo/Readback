import { useState } from "react";
import { api, type CheckDetail, type CheckSummary, type Incident, type ObservationGap } from "../api.ts";
import { CheckView } from "../components/CheckView.tsx";
import { VerdictTag } from "../components/Diagnosis.tsx";
import { AnalysisPanel } from "../components/AnalysisPanel.tsx";
import { duration, ErrorBox, fmtTime, humanize, shortWhen, Skeleton, spanText, StatusBadge, useData } from "../lib.tsx";
import { EmptyState, PageHeader, QuietArt } from "../ui.tsx";
import { IncidentTable } from "./MonitorDetail.tsx";

export function IncidentList() {
  const [filter, setFilter] = useState<"" | "open" | "resolved">("");
  const [data, error] = useData(() => api<{ incidents: Incident[] }>("GET", `/api/incidents${filter ? `?status=${filter}` : ""}`), [filter], 5000);
  return (
    <div>
      <PageHeader
        title="Incidents"
        description="One incident per ongoing problem, opened after the failure threshold and resolved after the recovery threshold."
        actions={
          <div className="segmented" role="radiogroup" aria-label="Show incidents">
            {([["", "All"], ["open", "Open"], ["resolved", "Resolved"]] as const).map(([value, label]) => (
              <button key={value} role="radio" aria-checked={filter === value} onClick={() => setFilter(value)}>{label}</button>
            ))}
          </div>
        }
      />
      <ErrorBox error={error} />
      {!data && !error && <div className="card stack" style={{ gap: 12 }}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={22} />)}</div>}
      {data && data.incidents.length === 0 && (
        <EmptyState art={<QuietArt />} title={filter === "open" ? "Nothing is broken right now" : filter === "resolved" ? "No resolved incidents yet" : "No incidents yet"}>
          {filter === "open"
            ? "Every monitor is passing or recovering. Incidents open here when checks keep failing."
            : "When a monitor's checks fail past its threshold, an incident opens here and your notification channels hear about it once."}
        </EmptyState>
      )}
      {data && data.incidents.length > 0 && <IncidentTable incidents={data.incidents} showMonitor />}
    </div>
  );
}

interface IncidentDetailResponse {
  incident: Incident & { firstCheckId: number | null; resolvingCheckId: number | null };
  events: { id: number; kind: string; checkId: number | null; details: Record<string, unknown>; createdAt: string }[];
  evidence: CheckSummary[];
  notifications: { id: number; event: string; status: string; attempts: number; lastError: string | null; deliveredAt: string | null; channelName: string }[];
  /** Periods Readback wasn't running, during the incident or just before it opened. */
  blindSpots?: ObservationGap[];
}

export function IncidentDetail({ id }: { id: number }) {
  const [data, error] = useData(() => api<IncidentDetailResponse>("GET", `/api/incidents/${id}`), [id], 5000);
  const [checkId, setCheckId] = useState<number | null>(null);
  const shown = checkId ?? data?.incident.firstCheckId ?? null;
  const [check] = useData(() => (shown ? api<{ check: CheckDetail }>("GET", `/api/checks/${shown}`) : Promise.resolve(null)), [shown]);

  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="stack"><Skeleton height={14} width="20%" /><Skeleton height={28} width="45%" /><div className="card stack">{[0, 1, 2].map((k) => <Skeleton key={k} height={18} />)}</div></div>;
  const { incident: i } = data;

  return (
    <div>
      <PageHeader
        crumbs={[["Incidents", "#/incidents"]]}
        title={i.title}
        status={<StatusBadge status={i.status} label={i.status === "open" ? "Open" : "Resolved"} />}
        description={<>Incident #{i.id} on <a href={`#/monitors/${i.monitorId}`}>{i.monitorName}</a>, {i.status === "open" ? `ongoing for ${duration(i.openedAt, null)}` : `lasted ${duration(i.openedAt, i.resolvedAt)}`}</>}
      />
      <div className="split">
        <div className="stack">
          <div className="card">
            <dl className="kv">
              <dt>Category</dt><dd>{humanize(i.category)}</dd>
              <dt>Opened</dt><dd>{fmtTime(i.openedAt)}</dd>
              <dt>Resolved</dt><dd>{fmtTime(i.resolvedAt)}</dd>
              <dt>Duration</dt><dd>{duration(i.openedAt, i.resolvedAt)}{i.status === "open" ? " (ongoing)" : ""}</dd>
              <dt>Failed checks</dt><dd>{i.failureCount}</dd>
            </dl>
            {(data.blindSpots ?? []).length > 0 && (
              <div className="notice" style={{ margin: "12px 0 0" }}>
                <strong>Readback wasn't watching for part of this.</strong>{" "}
                It wasn't running for {spanText(data.blindSpots!.reduce((n, g) => n + g.durationSeconds, 0))}
                {" "}({data.blindSpots!.map((g) => `${fmtTime(g.startedAt)} to ${g.endedAt ? fmtTime(g.endedAt) : "now"}`).join("; ")}),
                {" "}so the problem may have started earlier, or lasted a different time, than shown here.
              </div>
            )}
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
            <table className="dense">
              <thead><tr><th>Evidence</th><th>Result</th><th>Reason</th><th className="right">HTTP</th><th className="right">When</th></tr></thead>
              <tbody>
                {data.evidence.map((c) => (
                  <tr key={c.id} className={`clickable ${c.id === shown ? "selected" : ""}`} onClick={() => setCheckId(c.id)} tabIndex={0} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setCheckId(c.id))}>
                    <td className="muted">#{c.id}</td>
                    <td><span className="result"><span className={`dot ${c.status}`} aria-hidden="true" />{c.status === "degraded" ? "Slow" : c.status === "passed" ? "Passed" : "Failed"}</span></td>
                    <td className="muted">{humanize(c.failureKind)}{c.verdict && <span style={{ marginLeft: 6 }}><VerdictTag verdict={c.verdict} evidence={c.evidence} /></span>}</td>
                    <td className="right">{c.httpStatus ?? "—"}</td>
                    <td className="right muted" title={fmtTime(c.startedAt)}>{shortWhen(c.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="card split-side">{check?.check ? <CheckView check={check.check} /> : <span className="muted">Select a check from the timeline or evidence to see it here.</span>}</div>
      </div>
    </div>
  );
}
