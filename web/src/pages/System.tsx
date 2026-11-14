import { apiText } from "../api.ts";
import { ErrorBox, useData } from "../lib.tsx";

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

export function System() {
  const [text, error] = useData(() => apiText("/metrics"), [], 5000);
  const samples = text ? parseMetrics(text) : [];
  const get = (name: string, labels: Record<string, string> = {}) =>
    samples.filter((s) => s.name === name && Object.entries(labels).every(([k, v]) => s.labels[k] === v)).reduce((a, s) => a + s.value, 0);

  const lag = get("contractpulse_scheduler_lag_seconds");
  const checks = samples.filter((s) => s.name === "contractpulse_checks_total");
  const byStatus = (st: string) => checks.filter((s) => s.labels.status === st).reduce((a, s) => a + s.value, 0);
  const byKind = new Map<string, number>();
  for (const s of checks) if (s.labels.failure_kind && s.labels.failure_kind !== "none") byKind.set(s.labels.failure_kind, (byKind.get(s.labels.failure_kind) ?? 0) + s.value);
  const durCount = get("contractpulse_check_duration_seconds_count");
  const durSum = get("contractpulse_check_duration_seconds_sum");

  const tiles: { label: string; value: string; note?: string }[] = [
    { label: "Enabled monitors", value: String(get("contractpulse_monitors", { state: "enabled" })), note: `${get("contractpulse_monitors", { state: "disabled" })} paused` },
    { label: "Open incidents", value: String(get("contractpulse_open_incidents")) },
    { label: "Scheduler lag", value: fmtSeconds(lag), note: lag > 30 ? "▲ workers are falling behind" : "✓ on schedule" },
    { label: "Pending alerts", value: String(get("contractpulse_notifications", { status: "pending" })), note: `${get("contractpulse_notifications", { status: "failed" })} gave up` },
    { label: "Oldest pending alert", value: fmtSeconds(get("contractpulse_oldest_pending_notification_seconds")) },
    { label: "Avg check duration", value: durCount ? fmtSeconds(durSum / durCount) : "—", note: "this process, since start" },
  ];

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>System</h1>
          <div className="sub">Live from <code>/metrics</code> (Prometheus format). Point a Prometheus scraper at it with the API token as a bearer credential.</div>
        </div>
      </div>
      <ErrorBox error={error} />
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
