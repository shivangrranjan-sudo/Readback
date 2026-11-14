import { useState } from "react";
import { api, type DashboardMonitor, type MaintenanceWindow } from "../api.ts";
import { ErrorBox, fmtTime, useData } from "../lib.tsx";

type State = "active" | "upcoming" | "past";

/** datetime-local value for "now + minutes" in the browser's timezone. */
const localInput = (minutesFromNow: number) => {
  const d = new Date(Date.now() + minutesFromNow * 60_000 - new Date().getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};

export function Maintenance() {
  const [state, setState] = useState<State>("active");
  const [data, error, reload] = useData(() => api<{ windows: MaintenanceWindow[] }>("GET", `/api/maintenance-windows?state=${state}`), [state], 10000);
  const [monitors] = useData(() => api<{ monitors: DashboardMonitor[] }>("GET", "/api/dashboard"), []);
  const nameOf = (id: number | null) => (id === null ? "All monitors" : monitors?.monitors.find((m) => m.id === id)?.name ?? `Monitor #${id}`);

  const [monitorId, setMonitorId] = useState("");
  const [startsAt, setStartsAt] = useState(localInput(0));
  const [endsAt, setEndsAt] = useState(localInput(60));
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<unknown>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("POST", "/api/maintenance-windows", {
        monitorId: monitorId ? Number(monitorId) : null,
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
        reason: reason || undefined,
      });
      setReason("");
      reload();
    } catch (x) {
      setErr(x);
    }
  };

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Maintenance windows</h1>
          <div className="sub">Checks keep running and are recorded, but don’t open incidents, send alerts, feed baselines or count against uptime.</div>
        </div>
      </div>
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        <div className="card stack">
          <div className="tabs" style={{ marginBottom: 0 }}>
            {(["active", "upcoming", "past"] as State[]).map((s) => (
              <button key={s} className={state === s ? "active" : ""} onClick={() => setState(s)}>{s[0]!.toUpperCase() + s.slice(1)}</button>
            ))}
          </div>
          <ErrorBox error={error} />
          {data?.windows.length === 0 && <div className="muted">No {state} windows.</div>}
          {data?.windows.map((w) => (
            <div key={w.id} className="row" style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <strong>{nameOf(w.monitorId)}</strong>
                <div className="small muted">{fmtTime(w.startsAt)} → {fmtTime(w.endsAt)}{w.reason ? ` · ${w.reason}` : ""}</div>
              </div>
              {state !== "past" && <button onClick={() => api("POST", `/api/maintenance-windows/${w.id}/end`).then(reload, setErr)}>{state === "active" ? "End now" : "Cancel"}</button>}
              <button className="danger" onClick={() => api("DELETE", `/api/maintenance-windows/${w.id}`).then(reload, setErr)}>Delete</button>
            </div>
          ))}
        </div>
        <form className="card stack" onSubmit={create}>
          <h2>Schedule maintenance</h2>
          <ErrorBox error={err} />
          <label className="field">Applies to
            <select value={monitorId} onChange={(e) => setMonitorId(e.target.value)}>
              <option value="">All monitors</option>
              {monitors?.monitors.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
          <div className="form-grid">
            <label className="field">Starts<input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></label>
            <label className="field">Ends<input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></label>
          </div>
          <label className="field">Reason<input placeholder="Database migration" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <div><button className="primary">Schedule</button></div>
          <p className="hint" style={{ margin: 0 }}>Maximum 31 days. An incident that’s already open stays open and resolves on the first healthy check after the window.</p>
        </form>
      </div>
    </div>
  );
}
