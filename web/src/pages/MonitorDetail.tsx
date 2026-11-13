import { useState } from "react";
import {
  api,
  type Baseline,
  type CheckDetail,
  type CheckSummary,
  type Drift,
  type Incident,
  type Monitor,
} from "../api.ts";
import { ChangeList, CheckView, SchemaTree } from "../components/CheckView.tsx";
import { LatencyChart, type LatencyPoint } from "../components/LatencyChart.tsx";
import { duration, ErrorBox, fmtTime, humanize, navigate, StatusBadge, timeAgo, useData } from "../lib.tsx";

type Tab = "checks" | "latency" | "schema" | "incidents" | "config";

export function MonitorDetail({ id }: { id: number }) {
  const [tab, setTab] = useState<Tab>("checks");
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [m, error, reloadMonitor] = useData(
    () => api<{ monitor: Monitor; baseline: { version: number; status: string; sampleCount: number } | null }>("GET", `/api/monitors/${id}`),
    [id],
    5000,
  );
  const [checks, , reloadChecks] = useData(() => api<{ checks: CheckSummary[] }>("GET", `/api/monitors/${id}/checks?limit=50`), [id], 5000);

  const runCheck = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const r = await api<{ check: CheckDetail }>("POST", `/api/monitors/${id}/check`);
      setSelected(r.check.id);
      setTab("checks");
      reloadChecks();
      reloadMonitor();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async () => {
    if (!m) return;
    await api("PATCH", `/api/monitors/${id}`, { enabled: !m.monitor.enabled }).catch(setActionError);
    reloadMonitor();
  };

  if (error) return <ErrorBox error={error} />;
  if (!m) return <div className="muted">Loading…</div>;
  const mon = m.monitor;

  return (
    <div>
      <div className="page-head">
        <div style={{ minWidth: 0 }}>
          <div className="row">
            <h1>{mon.name}</h1>
            {mon.enabled ? <StatusBadge status={mon.lastStatus} /> : <StatusBadge status="disabled" label="Paused" />}
          </div>
          <div className="sub"><span className="pill">{mon.method}</span> {mon.url}</div>
          <div className="small muted">
            Last checked {timeAgo(mon.lastCheckedAt)}
            {mon.enabled && <> · next scheduled {fmtTime(mon.nextRunAt)}</>}
          </div>
        </div>
        <div className="spacer" />
        <div className="row">
          <button onClick={toggleEnabled}>{mon.enabled ? "Pause" : "Resume"}</button>
          <button onClick={() => navigate(`/monitors/${id}/edit`)}>Edit</button>
          <button className="primary" onClick={runCheck} disabled={busy}>{busy ? "Checking…" : "Check now"}</button>
        </div>
      </div>
      <ErrorBox error={actionError} />

      <div className="tabs" role="tablist">
        {(["checks", "latency", "schema", "incidents", "config"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)} role="tab" aria-selected={tab === t}>
            {t === "schema" ? "Schema & drift" : t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      {tab === "checks" && <ChecksTab checks={checks?.checks ?? null} selected={selected} onSelect={setSelected} />}
      {tab === "latency" && <LatencyTab id={id} onSelect={(c) => { setSelected(c); setTab("checks"); }} />}
      {tab === "schema" && <SchemaTab id={id} driftEnabled={mon.driftDetection} />}
      {tab === "incidents" && <IncidentsTab id={id} />}
      {tab === "config" && <ConfigTab monitor={mon} />}
    </div>
  );
}

function ChecksTab({ checks, selected, onSelect }: { checks: CheckSummary[] | null; selected: number | null; onSelect: (id: number) => void }) {
  const current = selected ?? checks?.[0]?.id ?? null;
  const [detail] = useData(() => (current ? api<{ check: CheckDetail }>("GET", `/api/checks/${current}`) : Promise.resolve(null)), [current]);
  if (!checks) return <div className="muted">Loading…</div>;
  if (checks.length === 0) return <div className="card empty-state">No checks yet. Press “Check now”.</div>;
  return (
    <div className="grid cols-2" style={{ alignItems: "start" }}>
      <div className="card table-wrap" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>#</th><th>Result</th><th>HTTP</th><th>Latency</th><th>When</th></tr></thead>
          <tbody>
            {checks.map((c) => (
              <tr key={c.id} className={`clickable ${c.id === current ? "selected" : ""}`} onClick={() => onSelect(c.id)}>
                <td className="muted">{c.id}</td>
                <td>
                  <StatusBadge status={c.status} />
                  {c.failureKind && <div className="small muted">{humanize(c.failureKind)}</div>}
                </td>
                <td>{c.httpStatus ?? "—"}</td>
                <td>{c.latencyMs !== null ? `${c.latencyMs} ms` : "—"}</td>
                <td className="small" title={fmtTime(c.startedAt)}>{timeAgo(c.startedAt)}<div className="muted">{c.trigger}</div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card">{detail?.check ? <CheckView check={detail.check} /> : <span className="muted">Loading…</span>}</div>
    </div>
  );
}

function LatencyTab({ id, onSelect }: { id: number; onSelect: (checkId: number) => void }) {
  const [data, error, reload] = useData(
    () =>
      api<{ baseline: { median: number; mad: number; p95: number; sampleCount: number } | null; thresholdMs: number | null; minSamples: number; baselineSince: string; series: LatencyPoint[] }>(
        "GET",
        `/api/monitors/${id}/latency?points=200`,
      ),
    [id],
    10000,
  );
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="muted">Loading…</div>;
  const b = data.baseline;
  const ready = b && b.sampleCount >= data.minSamples;
  return (
    <div className="stack">
      <div className="card">
        <LatencyChart series={data.series} medianMs={b?.median ?? null} thresholdMs={ready ? data.thresholdMs : null} onSelect={onSelect} />
      </div>
      <div className="card">
        <h2>Baseline</h2>
        <dl className="kv">
          <dt>Samples</dt><dd>{b?.sampleCount ?? 0} healthy checks since {fmtTime(data.baselineSince)} {!ready && <span className="muted">(anomaly detection starts at {data.minSamples})</span>}</dd>
          <dt>Median</dt><dd>{b ? `${Math.round(b.median)} ms` : "—"}</dd>
          <dt>MAD</dt><dd>{b ? `${b.mad.toFixed(1)} ms` : "—"}</dd>
          <dt>p95</dt><dd>{b ? `${Math.round(b.p95)} ms` : "—"}</dd>
          <dt>Anomaly threshold</dt><dd>{ready && data.thresholdMs ? `${data.thresholdMs} ms` : "—"}</dd>
        </dl>
        <p className="hint">
          Anomalous (degraded) checks are excluded from the baseline so a sustained slowdown keeps being reported. If a change in
          performance is intentional, reset the window.
        </p>
        <button onClick={() => api("POST", `/api/monitors/${id}/latency/reset`).then(reload)}>Reset latency baseline</button>
      </div>
    </div>
  );
}

function SchemaTab({ id, driftEnabled }: { id: number; driftEnabled: boolean }) {
  const [baselines, , reloadB] = useData(() => api<{ baselines: Baseline[] }>("GET", `/api/monitors/${id}/baselines`), [id]);
  const [drifts, , reloadD] = useData(() => api<{ drifts: Drift[] }>("GET", `/api/monitors/${id}/drifts`), [id], 10000);
  const [err, setErr] = useState<unknown>(null);
  const reload = () => {
    reloadB();
    reloadD();
  };
  if (!driftEnabled) return <div className="card empty-state">Schema drift detection is disabled for this monitor.</div>;
  if (!baselines || !drifts) return <div className="muted">Loading…</div>;
  const current = baselines.baselines.find((b) => b.status !== "superseded");
  const open = drifts.drifts.filter((d) => d.status === "open");

  const accept = async (driftId: number) => {
    setErr(null);
    try {
      await api("POST", `/api/drifts/${driftId}/accept`);
      reload();
    } catch (e) {
      setErr(e);
    }
  };
  const reset = async () => {
    await api("POST", `/api/monitors/${id}/baselines/reset`).catch(setErr);
    reload();
  };

  return (
    <div className="grid cols-2" style={{ alignItems: "start" }}>
      <div className="stack">
        <div className="card">
          <h2>Changes awaiting review ({open.length})</h2>
          <ErrorBox error={err} />
          {open.length === 0 && <div className="muted">No open drift. Responses match the baseline.</div>}
          {open.map((d) => (
            <div key={d.id} style={{ borderTop: "1px solid var(--border)", paddingTop: 10, marginTop: 10 }}>
              <div className="row">
                <StatusBadge status={d.severity === "breaking" ? "failed" : "degraded"} label={d.severity === "breaking" ? "Breaking" : "Non-breaking"} />
                <span className="small muted">
                  seen {d.occurrences}× · first check #{d.firstCheckId} · last {timeAgo(d.lastSeenAt)}
                </span>
                <div className="spacer" />
                <button onClick={() => accept(d.id)} title="Merge this shape into a new baseline version">Accept as new baseline</button>
              </div>
              <ChangeList changes={d.changes} />
            </div>
          ))}
        </div>
        <div className="card">
          <h2>Baseline history</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Version</th><th>Status</th><th>Origin</th><th>Samples</th><th>Created</th></tr></thead>
              <tbody>
                {baselines.baselines.map((b) => (
                  <tr key={b.id}>
                    <td>v{b.version}</td><td>{b.status}</td><td>{humanize(b.origin)}</td><td>{b.sampleCount}</td><td className="small">{fmtTime(b.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ marginTop: 10 }}><button onClick={reset}>Reset & relearn baseline</button></div>
        </div>
      </div>
      <div className="card">
        <h2>Current baseline {current && <span className="muted">v{current.version} · {current.status}</span>}</h2>
        {!current && <div className="muted">No baseline yet: it is learned from the first healthy responses.</div>}
        {current?.status === "learning" && <p className="hint">Learning: {current.sampleCount} sample(s) merged so far. Drift is reported once the baseline is active.</p>}
        {current?.schema && <div className="schema-tree"><SchemaTree node={current.schema} /></div>}
        <p className="hint">Fields marked <code>?</code> are optional (absent in some observed responses). A <code>null</code> type means the field is nullable.</p>
      </div>
    </div>
  );
}

function IncidentsTab({ id }: { id: number }) {
  const [data] = useData(() => api<{ incidents: Incident[] }>("GET", `/api/incidents?monitorId=${id}`), [id], 10000);
  if (!data) return <div className="muted">Loading…</div>;
  if (data.incidents.length === 0) return <div className="card empty-state">No incidents for this monitor.</div>;
  return <IncidentTable incidents={data.incidents} showMonitor={false} />;
}

export function IncidentTable({ incidents, showMonitor }: { incidents: Incident[]; showMonitor: boolean }) {
  return (
    <div className="card table-wrap" style={{ padding: 0 }}>
      <table>
        <thead><tr><th>#</th><th>Status</th>{showMonitor && <th>Monitor</th>}<th>Incident</th><th>Failures</th><th>Opened</th><th>Duration</th></tr></thead>
        <tbody>
          {incidents.map((i) => (
            <tr key={i.id} className="clickable" onClick={() => navigate(`/incidents/${i.id}`)}>
              <td className="muted">{i.id}</td>
              <td><StatusBadge status={i.status} /></td>
              {showMonitor && <td>{i.monitorName}</td>}
              <td>{i.title}<div className="small muted">{humanize(i.category)}</div></td>
              <td>{i.failureCount}</td>
              <td className="small">{fmtTime(i.openedAt)}</td>
              <td className="small">{duration(i.openedAt, i.resolvedAt)}{i.status === "open" ? " (ongoing)" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ConfigTab({ monitor: m }: { monitor: Monitor }) {
  return (
    <div className="grid cols-2" style={{ alignItems: "start" }}>
      <div className="card">
        <h2>Request</h2>
        <dl className="kv">
          <dt>Method / URL</dt><dd>{m.method} {m.url}</dd>
          <dt>Headers</dt><dd>{Object.keys(m.headers).length ? Object.entries(m.headers).map(([k, v]) => <div key={k}><code>{k}: {v}</code></div>) : "—"}</dd>
          <dt>Auth</dt><dd>{m.auth ? `${m.auth.type}${m.auth.headerName ? ` (${m.auth.headerName})` : ""} · stored encrypted, never shown` : "none"}</dd>
          <dt>Body</dt><dd>{m.requestBody ? <code>{m.requestBody}</code> : "—"}</dd>
          <dt>Timeout</dt><dd>{m.timeoutMs} ms, {m.maxRetries} retr{m.maxRetries === 1 ? "y" : "ies"} on transient errors</dd>
          <dt>Redirects</dt><dd>{m.followRedirects ? "followed (re-validated per hop)" : "not followed"}</dd>
          <dt>Interval</dt><dd>{m.intervalSeconds}s</dd>
          <dt>Incidents</dt><dd>open after {m.failureThreshold} failure(s), resolve after {m.recoveryThreshold} success(es)</dd>
        </dl>
      </div>
      <div className="card">
        <h2>Contract</h2>
        <dl className="kv">
          <dt>Expected status</dt><dd>{m.expectedStatusCodes?.join(", ") ?? "any 2xx"}</dd>
          <dt>OpenAPI</dt><dd>{m.openapi ? `spec #${m.openapi.specId} · ${m.openapi.method} ${m.openapi.path}` : "none"}</dd>
          <dt>Drift detection</dt><dd>{m.driftDetection ? `on (learn from ${m.baselineSamples} samples)` : "off"}</dd>
          <dt>Ignored paths</dt><dd>{m.schemaIgnorePaths.length ? m.schemaIgnorePaths.join(", ") : "—"}</dd>
        </dl>
        <h3>Assertions</h3>
        <pre>{JSON.stringify(m.assertions, null, 2)}</pre>
      </div>
    </div>
  );
}
