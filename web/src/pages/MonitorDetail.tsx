import { useState } from "react";
import {
  api,
  type Baseline,
  type CheckDetail,
  type CheckSummary,
  type Drift,
  type HistoryPoint,
  type Incident,
  type MaintenanceWindow,
  type Monitor,
} from "../api.ts";
import { LatencyTrendChart, OutcomeChart } from "../components/HistoryCharts.tsx";
import { ChangeList, CheckView, SchemaTree } from "../components/CheckView.tsx";
import { VerdictTag } from "../components/Diagnosis.tsx";
import { DeprecationNoticeBox, ValueChanges } from "../components/Signals.tsx";
import { LatencyChart, type LatencyPoint } from "../components/LatencyChart.tsx";
import { Pause, Pencil, Play, RefreshCw, Wrench } from "lucide-react";
import { duration, ErrorBox, fmtTime, humanize, navigate, Skeleton, StatusBadge, timeAgo, timeUntil, useData, useNow } from "../lib.tsx";
import { Facts, PageHeader, QuietArt } from "../ui.tsx";
import { toast } from "../toast.tsx";

const every = (sec: number) => (sec >= 3600 ? `${Math.round(sec / 3600)} h` : sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`);

/** Summary figures for the header, from the checks already loaded for the table. */
function checkStats(checks: CheckSummary[]) {
  if (checks.length === 0) return null;
  const lat = checks.map((c) => c.latencyMs).filter((v): v is number => v !== null).toSorted((a, b) => a - b);
  const q = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]! : null);
  const passed = checks.filter((c) => c.status !== "failed").length;
  return {
    count: checks.length,
    passRate: Math.round((passed / checks.length) * 1000) / 10,
    p50: q(0.5),
    p95: q(0.95),
    lastHttp: checks[0]?.httpStatus ?? null,
  };
}

type Tab = "checks" | "latency" | "history" | "schema" | "incidents" | "config";

export function MonitorDetail({ id }: { id: number }) {
  const [tab, setTab] = useState<Tab>("checks");
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const now = useNow(1000);
  const [m, error, reloadMonitor] = useData(
    () => api<{ monitor: Monitor; baseline: { version: number; status: string; sampleCount: number } | null }>("GET", `/api/monitors/${id}`),
    [id],
    5000,
  );
  const [checks, , reloadChecks] = useData(() => api<{ checks: CheckSummary[] }>("GET", `/api/monitors/${id}/checks?limit=50`), [id], 5000);
  const [windows, , reloadWindows] = useData(
    () => api<{ windows: MaintenanceWindow[] }>("GET", `/api/maintenance-windows?state=active&monitorId=${id}`),
    [id],
    10000,
  );

  const runCheck = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const r = await api<{ check: CheckDetail }>("POST", `/api/monitors/${id}/check`);
      setSelected(r.check.id);
      toast(`Check finished: ${r.check.status}`, r.check.status === "failed" ? "error" : "success");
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
    await api("PATCH", `/api/monitors/${id}`, { enabled: !m.monitor.enabled }).then(
      () => toast(m.monitor.enabled ? "Monitor paused" : "Monitor resumed: checking now", "info"),
      setActionError,
    );
    reloadMonitor();
  };

  if (error) return <ErrorBox error={error} />;
  if (!m) {
    return (
      <div className="stack">
        <Skeleton height={28} width="35%" />
        <Skeleton height={14} width="55%" />
        <Skeleton height={36} width="70%" />
        <div className="card stack"><Skeleton height={18} /><Skeleton height={18} /><Skeleton height={18} /><Skeleton height={18} /></div>
      </div>
    );
  }
  const mon = m.monitor;
  const stats = checkStats(checks?.checks ?? []);

  return (
    <div>
      <PageHeader
        crumbs={[["Monitors", "#/"]]}
        title={mon.name}
        status={mon.enabled ? <StatusBadge status={mon.lastStatus} /> : <StatusBadge status="disabled" label="Paused" />}
        description={
          <>
            <div className="endpoint"><span className="method">{mon.method}</span><span className="path">{mon.url}</span></div>
            <div className="small muted" style={{ marginTop: 4 }}>
              {mon.lastCheckedAt ? `Checked ${timeAgo(mon.lastCheckedAt)}` : "Not checked yet"}
              {mon.enabled ? `, next check ${timeUntil(mon.nextRunAt, now)}` : ", paused"}, every {every(mon.intervalSeconds)}
            </div>
          </>
        }
        actions={
          <>
            {!maintenanceOpen && (windows?.windows.length ?? 0) === 0 && (
              <button className="ghost" onClick={() => setMaintenanceOpen(true)} title="Pause alerting while you work on this API"><Wrench aria-hidden="true" /> Maintenance</button>
            )}
            <button onClick={toggleEnabled}>{mon.enabled ? <><Pause aria-hidden="true" /> Pause</> : <><Play aria-hidden="true" /> Resume</>}</button>
            <a className="btn" href={`#/monitors/${id}/edit`}><Pencil aria-hidden="true" /> Edit</a>
            <button className="primary" onClick={runCheck} disabled={busy}><RefreshCw aria-hidden="true" className={busy ? "spin" : undefined} /> {busy ? "Checking…" : "Check now"}</button>
          </>
        }
      />
      <ErrorBox error={actionError} />
      <MaintenanceBanner
        monitorId={id}
        active={windows?.windows ?? []}
        open={maintenanceOpen}
        onClose={() => setMaintenanceOpen(false)}
        onChange={() => { setMaintenanceOpen(false); reloadWindows(); reloadMonitor(); }}
        onError={setActionError}
      />
      <DeprecationNoticeBox notice={mon.deprecation} />
      {stats && (
        <div style={{ margin: "4px 0 22px" }}>
          <Facts
            items={[
              { label: `Passed, last ${stats.count} checks`, value: `${stats.passRate}%`, tone: stats.passRate < 95 ? "critical" : undefined },
              { label: "Median response", value: stats.p50 ?? "—", unit: stats.p50 === null ? undefined : "ms" },
              { label: "95th percentile", value: stats.p95 ?? "—", unit: stats.p95 === null ? undefined : "ms" },
              { label: "Last HTTP status", value: stats.lastHttp ?? "—" },
              { label: "Baseline", value: m.baseline ? `v${m.baseline.version}` : "—", unit: m.baseline ? m.baseline.status : undefined },
            ]}
          />
        </div>
      )}

      <div className="tabs" role="tablist">
        {(["checks", "latency", "history", "schema", "incidents", "config"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)} role="tab" aria-selected={tab === t}>
            {t === "schema" ? "Schema & drift" : t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      {tab === "checks" && <ChecksTab checks={checks?.checks ?? null} selected={selected} onSelect={setSelected} />}
      {tab === "latency" && <LatencyTab id={id} onSelect={(c) => { setSelected(c); setTab("checks"); }} />}
      {tab === "history" && <HistoryTab id={id} />}
      {tab === "schema" && <SchemaTab id={id} driftEnabled={mon.driftDetection} />}
      {tab === "incidents" && <IncidentsTab id={id} />}
      {tab === "config" && <ConfigTab monitor={mon} />}
    </div>
  );
}

function ChecksTab({ checks, selected, onSelect }: { checks: CheckSummary[] | null; selected: number | null; onSelect: (id: number) => void }) {
  const current = selected ?? checks?.[0]?.id ?? null;
  const [detail] = useData(() => (current ? api<{ check: CheckDetail }>("GET", `/api/checks/${current}`) : Promise.resolve(null)), [current]);
  if (!checks) return <div className="card stack" style={{ gap: 10 }}><Skeleton height={18} /><Skeleton height={18} /><Skeleton height={18} width="80%" /></div>;
  if (checks.length === 0) return <div className="card empty-hero"><QuietArt /><h2>No checks yet</h2><p>The scheduler runs the first one within a few seconds, or press Check now to run it immediately.</p></div>;
  return (
    <div className="split">
      <div className="card table-wrap" style={{ padding: 0 }}>
        <table className="dense">
          <thead><tr><th>Result</th><th>Reason</th><th className="right">HTTP</th><th className="right">Latency</th><th className="right">When</th></tr></thead>
          <tbody>
            {checks.map((c) => (
              <tr
                key={c.id}
                className={`clickable ${c.id === current ? "selected" : ""}`}
                onClick={() => onSelect(c.id)}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onSelect(c.id))}
                tabIndex={0}
                aria-selected={c.id === current}
              >
                <td><span className="result"><span className={`dot ${c.status}`} aria-hidden="true" />{c.status === "degraded" ? "Slow" : c.status === "passed" ? "Passed" : "Failed"}</span></td>
                <td className="muted">
                  {c.failureKind ? humanize(c.failureKind) : ""}
                  {c.verdict && <span style={{ marginLeft: 6 }}><VerdictTag verdict={c.verdict} evidence={c.evidence} /></span>}
                  {c.inMaintenance && <span className="pill pill-accent" style={{ marginLeft: 6 }}>maintenance</span>}
                </td>
                <td className="right">{c.httpStatus ?? "—"}</td>
                <td className="right">{c.latencyMs !== null ? `${c.latencyMs} ms` : "—"}</td>
                <td className="right muted" title={`${fmtTime(c.startedAt)} (check #${c.id}, ${c.trigger})`}>
                  {c.trigger === "manual" && <span className="pill" style={{ marginRight: 6 }}>manual</span>}
                  {timeAgo(c.startedAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card split-side">{detail?.check ? <CheckView check={detail.check} /> : <div className="stack" style={{ gap: 10 }}><Skeleton height={20} width="40%" /><Skeleton height={14} /><Skeleton height={14} /><Skeleton height={14} width="70%" /></div>}</div>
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
  if (!data) return <div className="card stack" style={{ gap: 10 }}><Skeleton height={18} /><Skeleton height={18} /><Skeleton height={18} width="80%" /></div>;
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
  if (!baselines || !drifts) return <div className="card stack" style={{ gap: 10 }}><Skeleton height={18} /><Skeleton height={18} /><Skeleton height={18} width="80%" /></div>;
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
        <ValueChanges monitorId={id} />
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
  if (!data) return <div className="card stack" style={{ gap: 10 }}><Skeleton height={18} /><Skeleton height={18} /><Skeleton height={18} width="80%" /></div>;
  if (data.incidents.length === 0) return <div className="card empty-hero"><QuietArt /><h2>No incidents</h2><p>When checks fail past the threshold set for this monitor, an incident opens here and alerts go out.</p></div>;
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
        <h3>Setup step</h3>
        {m.setupStep ? (
          <dl className="kv">
            <dt>Request</dt><dd>{m.setupStep.method} {m.setupStep.url}</dd>
            <dt>Secrets</dt><dd>body / auth stored encrypted, never shown</dd>
            <dt>Injects</dt>
            <dd>
              {m.setupStep.extract.map((e, i) => (
                <div key={i}><code>{e.from === "body" ? e.path : `header ${e.name}`}</code> → <code>{e.toHeader}: {e.prefix ?? ""}…</code></div>
              ))}
            </dd>
          </dl>
        ) : <div className="muted small">none: the request is sent directly</div>}
      </div>
      <div className="card">
        <h2>Contract</h2>
        <dl className="kv">
          <dt>Expected status</dt><dd>{m.expectedStatusCodes?.join(", ") ?? "any 2xx"}</dd>
          <dt>OpenAPI</dt><dd>{m.openapi ? `spec #${m.openapi.specId} · ${m.openapi.method} ${m.openapi.path}` : "none"}</dd>
          <dt>Drift detection</dt><dd>{m.driftDetection ? `on (learn from ${m.baselineSamples} samples)` : "off"}</dd>
          <dt>Ignored paths</dt><dd>{m.schemaIgnorePaths.length ? m.schemaIgnorePaths.join(", ") : "—"}</dd>
          <dt>Consumed fields</dt>
          <dd>
            {m.consumedPaths.length
              ? <>{m.consumedPaths.map((p) => <code key={p} style={{ marginRight: 6 }}>{p}</code>)}<div className="hint">Must be present; changes elsewhere are informational.</div></>
              : "whole response (no consumer contract)"}
          </dd>
        </dl>
        <h3>Assertions</h3>
        <pre>{JSON.stringify(m.assertions, null, 2)}</pre>
      </div>
    </div>
  );
}

function MaintenanceBanner({ monitorId, active, open, onClose, onChange, onError }: {
  monitorId: number;
  active: MaintenanceWindow[];
  open: boolean;
  onClose: () => void;
  onChange: () => void;
  onError: (e: unknown) => void;
}) {
  const [minutes, setMinutes] = useState(60);
  const [reason, setReason] = useState("");

  if (active.length > 0) {
    const w = active[0]!;
    return (
      <div className="banner" role="status">
        <span className="status disabled"><Wrench aria-hidden="true" /> In maintenance</span>
        <span className="small">
          {w.monitorId === null ? "All monitors are" : "This monitor is"} in maintenance until <strong>{fmtTime(w.endsAt)}</strong>
          {w.reason ? <> ({w.reason})</> : null}. Checks are recorded but won’t open incidents or send alerts.
        </span>
        <div className="spacer" />
        <button onClick={() => api("POST", `/api/maintenance-windows/${w.id}/end`).then(onChange, onError)}>End maintenance</button>
      </div>
    );
  }
  if (!open) return null;
  const start = async () => {
    try {
      await api("POST", "/api/maintenance-windows", {
        monitorId,
        endsAt: new Date(Date.now() + minutes * 60_000).toISOString(),
        reason: reason || undefined,
      });
      setReason("");
      toast("Maintenance started", "info");
      onChange();
    } catch (e) {
      onError(e);
    }
  };
  return (
    <div className="banner">
      <Wrench aria-hidden="true" style={{ width: 16, height: 16 }} />
      <strong className="small">Start maintenance for</strong>
      <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: "auto" }}>
        {[15, 30, 60, 120, 240, 480].map((m) => <option key={m} value={m}>{m < 60 ? `${m} min` : `${m / 60} h`}</option>)}
      </select>
      <input placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} style={{ maxWidth: 280 }} />
      <button className="primary" onClick={start}>Start maintenance</button>
      <button className="ghost" onClick={onClose}>Cancel</button>
    </div>
  );
}

function HistoryTab({ id }: { id: number }) {
  const [days, setDays] = useState(30);
  const [resolution, setResolution] = useState<"hour" | "day">("day");
  const [data, error] = useData(
    () => api<{ points: HistoryPoint[]; uptimePercent: number | null; totalChecks: number }>(
      "GET", `/api/monitors/${id}/history?days=${days}&resolution=${resolution}`),
    [id, days, resolution],
    60000,
  );
  const [table, setTable] = useState(false);
  if (error) return <ErrorBox error={error} />;
  const p = data?.points ?? [];
  const failed = p.reduce((a, x) => a + x.failed, 0);
  const p95s = p.map((x) => x.latencyP95).filter((v): v is number => v !== null);

  return (
    <div className="stack">
      <div className="row">
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: "auto" }}>
          {[1, 7, 30, 90, 365].map((d) => <option key={d} value={d}>Last {d === 1 ? "24 hours" : `${d} days`}</option>)}
        </select>
        <select value={resolution} onChange={(e) => setResolution(e.target.value as "hour" | "day")} style={{ width: "auto" }}>
          <option value="day">Per day</option>
          <option value="hour">Per hour</option>
        </select>
        <div className="spacer" />
        <button className="link small" onClick={() => setTable((t) => !t)}>{table ? "Show charts" : "Show table"}</button>
      </div>
      <div className="stat-tiles">
        <div className="card stat-tile"><div className="value">{data?.uptimePercent !== null && data?.uptimePercent !== undefined ? `${data.uptimePercent}%` : "—"}</div><div className="label">Uptime (passed + degraded, excl. maintenance)</div></div>
        <div className="card stat-tile"><div className="value">{data ? data.totalChecks.toLocaleString() : "—"}</div><div className="label">Checks in period</div></div>
        <div className="card stat-tile"><div className="value">{data ? failed.toLocaleString() : "—"}</div><div className="label">Failed checks</div></div>
        <div className="card stat-tile"><div className="value">{p95s.length ? `${Math.max(...p95s)} ms` : "—"}</div><div className="label">Worst p95 latency</div></div>
      </div>
      {data && p.length === 0 && (
        <div className="card empty-state">
          No rolled-up history yet. Hourly summaries are produced by the worker once an hour has fully elapsed.
        </div>
      )}
      {p.length > 0 && (table ? (
        <div className="card table-wrap" style={{ padding: 0 }}>
          <table>
            <thead><tr><th>Period</th><th>Uptime</th><th>Passed</th><th>Degraded</th><th>Failed</th><th>Maint.</th><th>p50</th><th>p95</th><th>Max</th></tr></thead>
            <tbody>
              {[...p].reverse().map((x) => (
                <tr key={x.bucketStart}>
                  <td className="small">{fmtTime(x.bucketStart)}</td>
                  <td>{x.uptimePercent ?? "—"}{x.uptimePercent !== null ? "%" : ""}</td>
                  <td>{x.passed}</td><td>{x.degraded}</td><td>{x.failed}</td><td>{x.maintenance}</td>
                  <td>{x.latencyP50 ?? "—"}</td><td>{x.latencyP95 ?? "—"}</td><td>{x.latencyMax ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid cols-2">
          <div className="card"><h2>Check outcomes</h2><OutcomeChart points={p} resolution={resolution} /></div>
          <div className="card"><h2>Latency percentiles</h2><LatencyTrendChart points={p} resolution={resolution} /></div>
        </div>
      ))}
      <p className="hint">
        Raw checks are kept for the retention period; these hourly summaries are kept forever. Daily p50/p95 are request-weighted
        averages of hourly percentiles.
      </p>
    </div>
  );
}
