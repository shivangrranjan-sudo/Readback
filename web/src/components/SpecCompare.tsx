import { useState } from "react";
import { api, type Spec, type SpecChange, type SpecComparison } from "../api.ts";
import { ErrorBox } from "../lib.tsx";

const SEV_ICON = { breaking: "✕", warning: "▲", info: "i" } as const;

export function Severity({ s }: { s: SpecChange["severity"] }) {
  return <span className={`sev ${s}`}>{SEV_ICON[s]} {s}</span>;
}

/**
 * Compare two OpenAPI versions (or a not-yet-uploaded candidate) and show
 * which monitors the change would break, with a migration action.
 */
export function SpecCompare({ specs, onMigrated }: { specs: Spec[]; onMigrated: () => void }) {
  const [fromId, setFromId] = useState<string>("");
  const [toId, setToId] = useState<string>("");
  const [candidate, setCandidate] = useState("");
  const [result, setResult] = useState<SpecComparison | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [migration, setMigration] = useState<{ moved: number[]; skipped: { monitorId: number; reason: string }[] } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [showInfo, setShowInfo] = useState(false);

  const compare = async () => {
    setBusy(true);
    setError(null);
    setMigration(null);
    try {
      const r = toId === "candidate"
        ? await api<SpecComparison>("POST", `/api/specs/${fromId}/compare`, { document: candidate })
        : await api<SpecComparison>("GET", `/api/specs/${fromId}/compare/${toId}`);
      setResult(r);
    } catch (e) {
      setError(e);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const migrate = async () => {
    try {
      setMigration(await api("POST", `/api/specs/${fromId}/migrate-monitors`, { toSpecId: Number(toId) }));
      setConfirming(false);
      onMigrated();
    } catch (e) {
      setError(e);
    }
  };

  const ops = result?.diff.operations ?? [];
  const visible = (c: SpecChange) => showInfo || c.severity !== "info";

  return (
    <div className="card stack">
      <div>
        <h2 style={{ marginBottom: 4 }}>Compare versions</h2>
        <p className="hint" style={{ margin: 0 }}>
          See what a new version of a spec would break for clients, and which of your monitors are affected, before it’s deployed.
        </p>
      </div>
      <div className="form-grid">
        <label className="field">Current version
          <select value={fromId} onChange={(e) => { setFromId(e.target.value); setResult(null); }}>
            <option value="">Select…</option>
            {specs.map((s) => <option key={s.id} value={s.id}>#{s.id} {s.name} {s.specVersion ? `(v${s.specVersion})` : ""}</option>)}
          </select>
        </label>
        <label className="field">New version
          <select value={toId} onChange={(e) => { setToId(e.target.value); setResult(null); }}>
            <option value="">Select…</option>
            {specs.filter((s) => String(s.id) !== fromId).map((s) => <option key={s.id} value={s.id}>#{s.id} {s.name} {s.specVersion ? `(v${s.specVersion})` : ""}</option>)}
            <option value="candidate">Paste a candidate (not saved)…</option>
          </select>
        </label>
      </div>
      {toId === "candidate" && (
        <label className="field">Candidate spec (YAML or JSON)
          <textarea value={candidate} onChange={(e) => setCandidate(e.target.value)} style={{ minHeight: 160 }} />
        </label>
      )}
      <div><button className="primary" disabled={!fromId || !toId || busy} onClick={compare}>{busy ? "Comparing…" : "Compare"}</button></div>
      <ErrorBox error={error} />

      {result && (
        <div className="stack">
          <div className="row">
            <Severity s="breaking" /> <strong>{result.diff.summary.breaking}</strong>
            <Severity s="warning" /> <strong>{result.diff.summary.warning}</strong>
            <Severity s="info" /> <strong>{result.diff.summary.info}</strong>
            <div className="spacer" />
            <label className="check"><input type="checkbox" checked={showInfo} onChange={(e) => setShowInfo(e.target.checked)} /> show info-level changes</label>
          </div>

          <div>
            <h3>Affected monitors</h3>
            {result.affectedMonitors.length === 0 ? (
              <div className="muted small">No monitor bound to this spec is affected.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Monitor</th><th>Operation</th><th>Impact</th></tr></thead>
                  <tbody>
                    {result.affectedMonitors.map((m) => (
                      <tr key={m.monitorId}>
                        <td><a href={`#/monitors/${m.monitorId}`}>{m.monitorName}</a></td>
                        <td><code>{m.operation}</code></td>
                        <td>
                          {m.operationRemoved ? <Severity s="breaking" /> : null}
                          {m.operationRemoved ? " operation removed" : <>{m.breaking > 0 && <><Severity s="breaking" /> {m.breaking} </>}{m.warnings > 0 && <><Severity s="warning" /> {m.warnings}</>}{m.breaking + m.warnings === 0 && "info only"}</>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div>
            <h3>Changes by operation</h3>
            {ops.length === 0 && <div className="muted small">The two versions are equivalent.</div>}
            {ops.map((op) => {
              const changes = op.changes.filter(visible);
              if (!changes.length) return null;
              return (
                <div key={`${op.method} ${op.path}`} style={{ borderTop: "1px solid var(--border)", padding: "8px 0" }}>
                  <div className="row"><span className="pill">{op.method}</span><code>{op.path}</code>{op.status !== "changed" && <span className="pill">{op.status}</span>}</div>
                  {changes.map((c, i) => (
                    <div key={i} className="row small" style={{ marginTop: 4, alignItems: "baseline", flexWrap: "nowrap" }}>
                      <Severity s={c.severity} />
                      <span><code>{c.message}</code> <span className="muted">· {c.location}</span></span>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>

          {toId !== "candidate" && result.affectedMonitors.length > 0 && (
            <div className="banner" style={{ margin: 0 }}>
              {!confirming && !migration && (
                <>
                  <span className="small">Point monitors at the new version once the change is deployed.</span>
                  <div className="spacer" />
                  <button onClick={() => setConfirming(true)}>Migrate monitors…</button>
                </>
              )}
              {confirming && (
                <>
                  <span className="small">Move every monitor on spec #{fromId} to #{toId}? Monitors whose operation no longer exists are skipped.</span>
                  <div className="spacer" />
                  <button className="primary" onClick={migrate}>Yes, migrate</button>
                  <button onClick={() => setConfirming(false)}>Cancel</button>
                </>
              )}
              {migration && (
                <span className="small">
                  Moved {migration.moved.length} monitor(s).
                  {migration.skipped.map((s) => <div key={s.monitorId}>Skipped #{s.monitorId}: {s.reason}</div>)}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
