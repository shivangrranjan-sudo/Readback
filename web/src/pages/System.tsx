import { api, apiText, type CoverageReport } from "../api.ts";
import { ErrorBox, fmtTime, spanText, timeAgo, useData } from "../lib.tsx";
import { Facts, PageHeader } from "../ui.tsx";

/** Parse Prometheus text format into name{labels} -> value samples. */
function parseMetrics(text: string): { name: string; labels: Record<string, string>; value: number }[] {
  const out: { name: string; labels: Record<string, string>; value: number }[] = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})?\s+(\S+)$/.exec(line);
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[2] ?? "").matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]!] = l[2]!;
    out.push({ name: m[1]!, labels, value: Number(m[3]) });
  }
  return out;
}

function fmtSeconds(s: number): string {
  if (s < 1) return `${Math.round(s * 1000)} ms`;
  if (s < 120) return `${s.toFixed(1)} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

const pct = (v: number | null) => (v === null ? "—" : `${Number(v.toFixed(2))}%`);

/**
 * Was Readback watching? Checks only happen while a worker runs; when the
 * machine sleeps or the stack is stopped, nothing is checked and nothing
 * looks wrong. This card makes those periods visible.
 */
function Watching() {
  const [day] = useData(() => api<CoverageReport>("GET", "/api/coverage?hours=24"), [], 15000);
  const [week, error] = useData(() => api<CoverageReport>("GET", "/api/coverage?hours=168"), [], 60000);
  const o = week?.observer ?? day?.observer ?? null;
  const gaps = (week?.gaps ?? []).toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
  return (
    <section className="card stack" aria-labelledby="watching-title">
      <h2 id="watching-title" style={{ margin: 0 }}>Was Readback watching?</h2>
      <ErrorBox error={error} />
      {week && !o && <div className="muted small">No worker has run yet. Once one does, this shows when it was and wasn't checking.</div>}
      {o && (
        <div>
          {o.running ? (
            <>Running. Watching without a break since {fmtTime(o.watchingSince)} ({spanText((Date.now() - new Date(o.watchingSince).getTime()) / 1000)}).</>
          ) : (
            <span className="warning-text">Not running. The worker last checked in {timeAgo(o.lastSeenAt)} ({fmtTime(o.lastSeenAt)}); nothing is being checked.</span>
          )}
        </div>
      )}
      {week && (
        <Facts
          items={[
            { label: "Watched, last 24 h", value: pct(day?.coveragePct ?? null), tone: (day?.coveragePct ?? 100) < 99.5 ? "warning" : undefined },
            { label: "Watched, last 7 days", value: pct(week.coveragePct), tone: (week.coveragePct ?? 100) < 99.5 ? "warning" : undefined },
            { label: "Not watching, last 7 days", value: spanText(week.blindSeconds) },
            { label: "Checks missed, last 7 days", value: `≈ ${week.missedChecks.toLocaleString()}` },
          ]}
        />
      )}
      {gaps.length > 0 && (
        <div className="table-wrap">
          <table className="dense">
            <thead><tr><th>Not watching from</th><th>Until</th><th className="right">For</th><th>Known from</th></tr></thead>
            <tbody>
              {gaps.map((g) => (
                <tr key={g.id ?? "ongoing"}>
                  <td>{fmtTime(g.startedAt)}</td>
                  <td>{g.endedAt ? fmtTime(g.endedAt) : <span className="warning-text">still not running</span>}</td>
                  <td className="right">{spanText(g.durationSeconds)}</td>
                  <td className="muted">{g.source === "heartbeat" ? "worker heartbeat" : "check history (before heartbeats existed)"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {week && gaps.length === 0 && o && <div className="muted small">No gaps in the last 7 days.</div>}
      <div className="hint">
        A gap is any stretch over 2 minutes with no worker running: the laptop asleep or off, the stack stopped, or the database unreachable.
        Uptime figures only count checks that ran, so read them together with these.
      </div>
    </section>
  );
}

export function System() {
  const [text, error] = useData(() => apiText("/metrics"), [], 5000);
  const samples = text ? parseMetrics(text) : [];
  const get = (name: string, labels: Record<string, string> = {}) =>
    samples.filter((s) => s.name === name && Object.entries(labels).every(([k, v]) => s.labels[k] === v)).reduce((a, s) => a + s.value, 0);

  const lag = get("readback_scheduler_lag_seconds");
  const checks = samples.filter((s) => s.name === "readback_checks_total");
  const byStatus = (st: string) => checks.filter((s) => s.labels.status === st).reduce((a, s) => a + s.value, 0);
  const byKind = new Map<string, number>();
  for (const s of checks) if (s.labels.failure_kind && s.labels.failure_kind !== "none") byKind.set(s.labels.failure_kind, (byKind.get(s.labels.failure_kind) ?? 0) + s.value);
  const durCount = get("readback_check_duration_seconds_count");
  const durSum = get("readback_check_duration_seconds_sum");

  const tiles: { label: string; value: string; note?: string }[] = [
    { label: "Enabled monitors", value: String(get("readback_monitors", { state: "enabled" })), note: `${get("readback_monitors", { state: "disabled" })} paused` },
    { label: "Open incidents", value: String(get("readback_open_incidents")) },
    { label: "Scheduler lag", value: fmtSeconds(lag), note: lag > 30 ? "▲ workers are falling behind" : "✓ on schedule" },
    { label: "Pending alerts", value: String(get("readback_notifications", { status: "pending" })), note: `${get("readback_notifications", { status: "failed" })} gave up` },
    { label: "Oldest pending alert", value: fmtSeconds(get("readback_oldest_pending_notification_seconds")) },
    { label: "Avg check duration", value: durCount ? fmtSeconds(durSum / durCount) : "—", note: "this process, since start" },
  ];

  return (
    <div className="stack">
      <PageHeader
        title="System"
        description={<>How Readback itself is doing, live from <code>/metrics</code>. Point a Prometheus scraper at it with the API token as a bearer credential.</>}
      />
      <ErrorBox error={error} />
      <Watching />
      <div className="stat-tiles">
        {tiles.map((t) => (
          <div key={t.label} className="card stat-tile">
            <div className="value">{text ? t.value : "—"}</div>
            <div className="label">{t.label}</div>
            {t.note && <div className="small muted">{t.note}</div>}
          </div>
        ))}
      </div>
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        <div className="card">
          <h2>Checks run by this process</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Result</th><th style={{ textAlign: "right" }}>Count</th></tr></thead>
              <tbody>
                <tr><td>✓ passed</td><td style={{ textAlign: "right" }}>{byStatus("passed")}</td></tr>
                <tr><td>▲ degraded</td><td style={{ textAlign: "right" }}>{byStatus("degraded")}</td></tr>
                <tr><td>✕ failed</td><td style={{ textAlign: "right" }}>{byStatus("failed")}</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div className="card">
          <h2>Failures by kind</h2>
          {byKind.size === 0 ? <div className="muted small">No failures recorded by this process.</div> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Failure kind</th><th style={{ textAlign: "right" }}>Count</th></tr></thead>
                <tbody>
                  {[...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => (
                    <tr key={k}><td><code>{k}</code></td><td style={{ textAlign: "right" }}>{v}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
      <details className="card">
        <summary style={{ cursor: "pointer" }}>Raw metrics</summary>
        <pre style={{ marginTop: 10, maxHeight: 400, overflow: "auto" }}>{text}</pre>
      </details>
    </div>
  );
}
