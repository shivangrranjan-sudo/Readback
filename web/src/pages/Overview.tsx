import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Download, LayoutGrid, List, Plus, Search, Upload } from "lucide-react";
import { api, ApiError, apiText, type CoverageReport, type DashboardMonitor, type ImportResult } from "../api.ts";
import { ActivityFeed } from "../components/ActivityFeed.tsx";
import { FleetTimeline } from "../components/FleetTimeline.tsx";
import { GetStarted } from "../components/GetStarted.tsx";
import { Sparkline } from "../components/Sparkline.tsx";
import { SunsetTag } from "../components/Signals.tsx";
import { duration, ErrorBox, Skeleton, spanText, StatusBadge, timeAgo, timeUntil, useData, useNow } from "../lib.tsx";
import { toast } from "../toast.tsx";
import { ContractArt, EmptyState, Facts, PageHeader } from "../ui.tsx";

type Filter = "all" | "failing" | "degraded" | "paused";
type View = "list" | "cards";

const VIEW_KEY = "readback.monitorView";
const readView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === "cards" ? "cards" : "list";
  } catch {
    return "list";
  }
};

const isFailing = (m: DashboardMonitor) => m.enabled && (m.openIncident !== null || m.lastStatus === "failed");
const isDegraded = (m: DashboardMonitor) => m.enabled && !isFailing(m) && m.lastStatus === "degraded";

/** The state that matters most about a monitor right now. */
function stateOf(m: DashboardMonitor): "failed" | "degraded" | "passed" | "maintenance" | "paused" | "unknown" {
  if (!m.enabled) return "paused";
  if (m.inMaintenance) return "maintenance";
  if (isFailing(m)) return "failed";
  if (m.lastStatus === "degraded") return "degraded";
  if (m.lastStatus === "passed") return "passed";
  return "unknown";
}

/** 88 -> "88%", 99.5 -> "99.5%": no trailing zeros. */
const pct = (v: number) => `${Number(v.toFixed(2))}%`;
const every = (s: number) => (s >= 3600 ? `${Math.round(s / 3600)}h` : s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`);

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = values.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

/**
 * The answer to "is everything OK?" as a sentence, not a wall of numbers.
 * Failing monitors are named and linked, because that's where you go next.
 */
function HealthHeadline({ monitors }: { monitors: DashboardMonitor[] }) {
  const enabled = monitors.filter((m) => m.enabled);
  const failing = enabled.filter(isFailing);
  const degraded = enabled.filter(isDegraded);
  const unchecked = enabled.filter((m) => m.lastStatus === null);
  let tone = "", text: string;
  if (enabled.length === 0) {
    tone = "idle";
    text = monitors.length ? "All monitors are paused" : "Nothing is being monitored yet";
  } else if (failing.length) {
    tone = "failing";
    text = failing.length === 1 ? "1 monitor is failing" : `${failing.length} monitors are failing`;
  } else if (degraded.length) {
    tone = "degraded";
    text = degraded.length === 1 ? "1 monitor is slower than usual" : `${degraded.length} monitors are slower than usual`;
  } else if (unchecked.length === enabled.length) {
    tone = "idle";
    text = "Waiting for the first checks";
  } else {
    text = enabled.length === 1 ? "Your monitor is healthy" : `All ${enabled.length} monitors are healthy`;
  }
  const named = (failing.length ? failing : degraded).slice(0, 3);
  return (
    <div className="health" role="status">
      <span className={`health-mark ${tone}`} aria-hidden="true" />
      <div>
        <div className="health-text">{text}</div>
        {named.length > 0 && (
          <div className="health-detail">
            {named.map((m, i) => (
              <span key={m.id}>
                {i > 0 && ", "}
                <a href={`#/monitors/${m.id}`}>{m.name}</a>
                {m.openIncident && <span className="muted">: {m.openIncident.title}, for {duration(m.openIncident.openedAt, null)}</span>}
              </span>
            ))}
            {(failing.length || degraded.length) > named.length && <span className="muted"> and {(failing.length || degraded.length) - named.length} more</span>}
          </div>
        )}
      </div>
    </div>
  );
}

/** Coverage below this is worth pointing out next to an uptime figure. */
const FULLY_WATCHED = 99.5;

/**
 * Shown when no worker has checked in recently: everything else on this page
 * is then a picture of the past, and should say so.
 */
function NotRunningBanner({ coverage }: { coverage: CoverageReport | null }) {
  const o = coverage?.observer;
  if (!o || o.running) return null;
  return (
    <div className="notice" role="status">
      <strong>Readback isn't checking anything right now.</strong>{" "}
      The worker last ran {timeAgo(o.lastSeenAt)} ({new Date(o.lastSeenAt).toLocaleString()}), so these results are {spanText((Date.now() - new Date(o.lastSeenAt).getTime()) / 1000)} old.
      Start it again (for the live stack: <code>npm run live:up</code>) and it will catch up with one check per monitor.
    </div>
  );
}

function OverviewFacts({ monitors, coverage }: { monitors: DashboardMonitor[]; coverage: CoverageReport | null }) {
  const enabled = monitors.filter((m) => m.enabled);
  const incidents = monitors.filter((m) => m.openIncident).length;
  const drifts = monitors.reduce((n, m) => n + m.openDrifts, 0);
  const judged = monitors.reduce((n, m) => n + m.checks24h, 0);
  const uptime = judged > 0 ? monitors.reduce((n, m) => n + (m.uptime24h ?? 0) * m.checks24h, 0) / judged : null;
  const latency = median(enabled.map((m) => m.lastLatencyMs).filter((v): v is number => v !== null));
  return (
    <Facts
      items={[
        { label: "Uptime, last 24 h", value: uptime === null ? "—" : pct(uptime) },
        ...(coverage && coverage.coveragePct !== null
          ? [{
              label: "Watched, last 24 h",
              value: pct(coverage.coveragePct),
              tone: coverage.coveragePct < FULLY_WATCHED ? ("warning" as const) : undefined,
            }]
          : []),
        { label: "Median response", value: latency ?? "—", unit: latency === null ? undefined : "ms" },
        { label: "Open incidents", value: incidents, tone: incidents ? "critical" : undefined },
        { label: "Schema drifts to review", value: drifts, tone: drifts ? "warning" : undefined },
        { label: "Checks, last 24 h", value: judged.toLocaleString() },
      ]}
    />
  );
}

/** Tooltip explaining what uptime is based on when Readback wasn't always running. */
function watchedNote(m: DashboardMonitor): string | undefined {
  if (!m.enabled || m.coverage24h === null || m.coverage24h >= FULLY_WATCHED) return undefined;
  const missed = m.missedChecks24h > 0 ? ` About ${m.missedChecks24h} scheduled check${m.missedChecks24h === 1 ? "" : "s"} didn't run.` : "";
  return `Uptime counts only the checks that ran. Readback was running for ${pct(m.coverage24h)} of the last 24 hours.${missed}`;
}

function MonitorRow({ m, now }: { m: DashboardMonitor; now: number }) {
  const state = stateOf(m);
  const stateLabel = { failed: "Failing", degraded: "Slow", passed: "Healthy", maintenance: "In maintenance", paused: "Paused", unknown: "Not checked yet" }[state];
  return (
    <a href={`#/monitors/${m.id}`} className="monitor-row">
      <div className="row-title">
        <span className={`dot ${state === "paused" || state === "unknown" ? "" : state}`} title={stateLabel} aria-hidden="true" />
        <div className="row-sub">
          <div className="row-name-line">
            <span className="row-name">{m.name}</span>
            <span className="visually-hidden">, {stateLabel}</span>
            {m.openDrifts > 0 && <span className="pill pill-warning">{m.openDrifts} drift{m.openDrifts > 1 ? "s" : ""}</span>}
            <SunsetTag notice={m.deprecation} />
            {m.hasSpec && <span className="pill">OpenAPI</span>}
            {state === "maintenance" && <span className="pill pill-accent">maintenance</span>}
            {state === "paused" && <span className="pill">paused</span>}
          </div>
          {m.openIncident ? (
            <div className="row-incident">{m.openIncident.title}</div>
          ) : (
            <div className="row-url"><span className="method-tag">{m.method}</span> {m.url}</div>
          )}
        </div>
      </div>
      <div className="hide-sm"><Sparkline values={m.recentLatencies} height={26} compact /></div>
      <div className="row-metric">
        {m.lastLatencyMs !== null ? `${m.lastLatencyMs} ms` : "—"}
        <small>latest</small>
      </div>
      <div className="row-metric hide-sm" title={watchedNote(m)}>
        {m.uptime24h === null ? "—" : pct(m.uptime24h)}
        <small>{m.enabled && m.coverage24h !== null && m.coverage24h < FULLY_WATCHED ? `${Math.floor(m.coverage24h)}% watched` : "24 h"}</small>
      </div>
      <div className="row-metric row-when hide-sm">
        {m.lastCheckedAt ? timeAgo(m.lastCheckedAt) : "never"}
        <small>{!m.enabled ? "paused" : m.inMaintenance ? "maintenance" : `next ${timeUntil(m.nextRunAt, now)}`}</small>
      </div>
      <ChevronRight className="row-chevron hide-sm" aria-hidden="true" />
    </a>
  );
}

function MonitorCard({ m, now }: { m: DashboardMonitor; now: number }) {
  const strip = [...Array(Math.max(0, 30 - m.recentStatuses.length)).fill("empty"), ...m.recentStatuses];
  const offset = 30 - m.recentStatuses.length;
  return (
    <a href={`#/monitors/${m.id}`} className={`card monitor-card edge-${stateOf(m) === "unknown" ? "unknown" : stateOf(m)}`}>
      <div className="monitor-card-head">
        <div style={{ minWidth: 0 }}>
          <div className="monitor-name">{m.name}</div>
          <div className="url"><span className="method-tag">{m.method}</span> {m.url}</div>
        </div>
        {m.enabled ? <StatusBadge status={m.lastStatus} /> : <StatusBadge status="disabled" label="Paused" />}
      </div>
      {m.openIncident && (
        <div className="incident-line">
          <StatusBadge status="open" label="Incident" />
          <span className="incident-title">{m.openIncident.title}</span>
          <span className="muted small">since {timeAgo(m.openIncident.openedAt)}</span>
        </div>
      )}
      <div className="monitor-metrics">
        <div>
          <div className="metric-value">{m.lastLatencyMs !== null ? `${m.lastLatencyMs} ms` : "—"}</div>
          <div className="metric-label">latest</div>
        </div>
        <div title={watchedNote(m)}>
          <div className="metric-value">{m.uptime24h === null ? "—" : pct(m.uptime24h)}</div>
          <div className="metric-label">
            uptime 24 h{m.enabled && m.coverage24h !== null && m.coverage24h < FULLY_WATCHED ? `, ${Math.floor(m.coverage24h)}% watched` : ""}
          </div>
        </div>
        <div className="metric-spark"><Sparkline values={m.recentLatencies} /></div>
      </div>
      <div className="strip" role="img" aria-label={`Last ${m.recentStatuses.length} check results`}>
        {strip.map((s, i) => (
          <span key={i} className={s} title={s === "empty" ? "" : `${s}${m.recentLatencies[i - offset] != null ? `, ${m.recentLatencies[i - offset]} ms` : ""}`} />
        ))}
      </div>
      <div className="monitor-foot">
        <span>{m.lastCheckedAt ? `checked ${timeAgo(m.lastCheckedAt)}` : "not checked yet"}</span>
        {m.enabled && !m.inMaintenance && <span>next {timeUntil(m.nextRunAt, now)}</span>}
        <span>every {every(m.intervalSeconds)}</span>
        <span className="spacer" />
        {m.hasSpec && <span className="pill">OpenAPI</span>}
        {m.openDrifts > 0 && <span className="pill pill-warning">{m.openDrifts} drift{m.openDrifts > 1 ? "s" : ""}</span>}
        <SunsetTag notice={m.deprecation} />
        {m.inMaintenance && <span className="pill pill-accent">maintenance</span>}
      </div>
    </a>
  );
}

function LoadingState() {
  return (
    <div className="stack">
      <Skeleton height={28} width="38%" />
      <Skeleton height={44} width="70%" />
      <div className="card stack" style={{ gap: 10 }}>{[0, 1, 2].map((i) => <Skeleton key={i} height={18} />)}</div>
      <div className="card stack" style={{ gap: 14 }}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={34} />)}</div>
    </div>
  );
}

export function Overview() {
  const [data, error, reload] = useData(() => api<{ monitors: DashboardMonitor[] }>("GET", "/api/dashboard"), [], 5000);
  const [coverage] = useData(() => api<CoverageReport>("GET", "/api/coverage?hours=24"), [], 15000);
  const monitors = data?.monitors ?? [];
  const now = useNow(1000);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>(readView);
  const searchRef = useRef<HTMLInputElement>(null);

  // "/" jumps to the search box (outside text fields), like most developer tools.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key !== "/" || e.ctrlKey || e.metaKey || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const chooseView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* remembered for this visit only */
    }
  };

  const counts = useMemo(
    () => ({
      all: monitors.length,
      failing: monitors.filter(isFailing).length,
      degraded: monitors.filter(isDegraded).length,
      paused: monitors.filter((m) => !m.enabled).length,
    }),
    [monitors],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return monitors
      .filter((m) => filter === "all" || (filter === "failing" ? isFailing(m) : filter === "degraded" ? isDegraded(m) : !m.enabled))
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.url.toLowerCase().includes(q))
      // Problems first, then by name: the eye should land on what needs attention.
      .toSorted((a, b) => Number(isFailing(b)) - Number(isFailing(a)) || Number(isDegraded(b)) - Number(isDegraded(a)) || a.name.localeCompare(b.name));
  }, [monitors, filter, query]);

  // ---- monitors as code: export to / import from a YAML file
  const fileInput = useRef<HTMLInputElement>(null);
  const [plan, setPlan] = useState<{ document: string; result: ImportResult } | null>(null);
  const [ioError, setIoError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const exportYaml = async () => {
    setIoError(null);
    try {
      const text = await apiText("/api/monitors/export");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([text], { type: "application/yaml" }));
      link.download = "readback-monitors.yaml";
      link.click();
      URL.revokeObjectURL(link.href);
      toast(`Exported ${monitors.length} monitor${monitors.length === 1 ? "" : "s"}`);
    } catch (err) {
      setIoError(err);
    }
  };

  /** Send the document; a 422 still carries a normal result listing the problems. */
  const sendImport = async (document: string, dryRun: boolean): Promise<ImportResult> => {
    try {
      return await api<ImportResult>("POST", "/api/monitors/import", { document, dryRun });
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as ImportResult | null) : null;
      if (body && Array.isArray(body.errors)) return body;
      throw err;
    }
  };

  // Step 1: a dry run, so the user sees exactly what would change before anything does.
  const pickFile = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = ""; // allow picking the same file again
    if (!file) return;
    setIoError(null);
    setPlan(null);
    try {
      const document = await file.text();
      setPlan({ document, result: await sendImport(document, true) });
    } catch (err) {
      setIoError(err);
    }
  };

  // Step 2: apply the same document for real.
  const applyImport = async () => {
    if (!plan) return;
    setBusy(true);
    try {
      const result = await sendImport(plan.document, false);
      if (result.errors.length === 0) {
        toast(`Imported: ${result.created.length} created, ${result.updated.length} updated`);
        setPlan(null);
      } else setPlan({ document: plan.document, result });
      reload();
    } catch (err) {
      setIoError(err);
    } finally {
      setBusy(false);
    }
  };

  const anyChecked = monitors.some((m) => m.lastCheckedAt !== null);
  const filters: [Filter, string][] = [["all", "All"], ["failing", "Failing"], ["degraded", "Slow"], ["paused", "Paused"]];

  return (
    <div>
      <PageHeader
        title="Monitors"
        actions={
          <>
            <button className="ghost" onClick={() => fileInput.current?.click()} title="Create or update monitors from an exported YAML or JSON file"><Upload aria-hidden="true" /> Import</button>
            <button className="ghost" onClick={exportYaml} disabled={monitors.length === 0} title="Download every monitor's configuration as YAML. Secrets are never included."><Download aria-hidden="true" /> Export</button>
            <a className="btn primary" href="#/monitors/new" title="Create a monitor (N)"><Plus aria-hidden="true" /> New monitor</a>
          </>
        }
      />
      <input ref={fileInput} type="file" accept=".yaml,.yml,.json,text/yaml,application/json" hidden onChange={(e) => pickFile(e.target.files?.[0])} />

      <ErrorBox error={error} />
      <ErrorBox error={ioError} />
      {monitors.length > 0 && <NotRunningBanner coverage={coverage} />}

      {plan && (
        <div className="card stack" style={{ marginBottom: 20 }} role="region" aria-label="Import preview">
          <h2 style={{ margin: 0 }}>{plan.result.dryRun ? "Review this import" : "Import didn't finish"}</h2>
          {plan.result.errors.length > 0 ? (
            <>
              <div>The file has problems, so nothing was changed. Fix these and import it again:</div>
              {plan.result.errors.map((e, i) => (
                <div key={i} className="issue bad">
                  <span className="mark">✗</span>
                  <span><strong>{e.monitor}</strong><div className="small muted">{e.problems.join("; ")}</div></span>
                </div>
              ))}
            </>
          ) : (
            <>
              <div>
                This creates <strong>{plan.result.created.length}</strong> and updates <strong>{plan.result.updated.length}</strong> monitor{plan.result.created.length + plan.result.updated.length === 1 ? "" : "s"}. Nothing is deleted.
              </div>
              {plan.result.created.length > 0 && <div className="small"><span className="pill">new</span> {plan.result.created.join(", ")}</div>}
              {plan.result.updated.length > 0 && <div className="small"><span className="pill">update</span> {plan.result.updated.join(", ")}</div>}
              <div className="hint">Monitors are matched by name. Existing monitors keep their stored credentials unless the file provides new ones.</div>
            </>
          )}
          <div className="row">
            {plan.result.dryRun && plan.result.errors.length === 0 && (
              <button className="primary" disabled={busy} onClick={applyImport}>{busy ? "Importing…" : "Import monitors"}</button>
            )}
            <button onClick={() => setPlan(null)}>{plan.result.dryRun && plan.result.errors.length === 0 ? "Cancel" : "Close"}</button>
          </div>
        </div>
      )}

      {!data && !error && <LoadingState />}

      {data && monitors.length === 0 && (
        <div className="overview-layout">
          <EmptyState
            art={<ContractArt />}
            title="Watch your first API"
            actions={
              <>
                <a className="btn primary" href="#/monitors/new"><Plus aria-hidden="true" /> Create a monitor</a>
                <button onClick={() => fileInput.current?.click()}><Upload aria-hidden="true" /> Import from a file</button>
              </>
            }
          >
            A monitor calls an endpoint on a schedule and checks that the answer still matches its contract: the status, the shape, the types and the speed.
            Exploring? Run <code>npm run demo</code> for a guided example.
          </EmptyState>
          <aside className="overview-rail"><GetStarted monitorCount={0} anyChecked={false} /></aside>
        </div>
      )}

      {data && monitors.length > 0 && (
        <>
          <HealthHeadline monitors={monitors} />
          <div style={{ marginBottom: 22 }}><OverviewFacts monitors={monitors} coverage={coverage} /></div>
          <FleetTimeline monitors={monitors} />

          <div className="overview-layout">
            <div>
              <div className="toolbar-row">
                <div className="segmented" role="radiogroup" aria-label="Show monitors">
                  {filters.map(([key, label]) => (
                    <button key={key} role="radio" aria-checked={filter === key} onClick={() => setFilter(key)}>
                      {label} <span className="count">{counts[key]}</span>
                    </button>
                  ))}
                </div>
                <div className="search-field">
                  <Search aria-hidden="true" />
                  <input ref={searchRef} type="search" placeholder="Filter by name or URL…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Filter monitors by name or URL" onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())} />
                  {!query && <kbd aria-hidden="true">/</kbd>}
                </div>
                <div className="spacer" />
                <div className="segmented" role="radiogroup" aria-label="Layout">
                  <button role="radio" aria-checked={view === "list"} onClick={() => chooseView("list")} aria-label="List" title="List"><List aria-hidden="true" style={{ width: 15, height: 15 }} /></button>
                  <button role="radio" aria-checked={view === "cards"} onClick={() => chooseView("cards")} aria-label="Cards" title="Cards"><LayoutGrid aria-hidden="true" style={{ width: 15, height: 15 }} /></button>
                </div>
              </div>

              {visible.length === 0 && (
                <div className="card empty-state">
                  <p>No monitors match{query ? ` “${query}”` : ""}{filter !== "all" ? ` in ${filters.find(([k]) => k === filter)![1].toLowerCase()}` : ""}.</p>
                  <button className="link" onClick={() => { setFilter("all"); setQuery(""); }}>Show all monitors</button>
                </div>
              )}

              {visible.length > 0 && view === "list" && (
                <div className="card monitor-list">
                  <div className="list-head" aria-hidden="true">
                    <span>Monitor</span><span>Response time</span><span>Latest</span><span>Uptime</span><span>Last check</span><span />
                  </div>
                  {visible.map((m) => <MonitorRow key={m.id} m={m} now={now} />)}
                </div>
              )}
              {visible.length > 0 && view === "cards" && (
                <div className="monitor-grid">{visible.map((m) => <MonitorCard key={m.id} m={m} now={now} />)}</div>
              )}
            </div>

            <aside className="overview-rail" aria-label="Activity">
              <GetStarted monitorCount={monitors.length} anyChecked={anyChecked} />
              <ActivityFeed />
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
