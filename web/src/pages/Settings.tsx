import { useState } from "react";
import { api, type Spec } from "../api.ts";
import { ErrorBox, fmtTime, StatusBadge, useData } from "../lib.tsx";
import { SpecCompare } from "../components/SpecCompare.tsx";

export function Specs() {
  const [data, error, reload] = useData(() => api<{ specs: Spec[] }>("GET", "/api/specs"), []);
  const [name, setName] = useState("");
  const [doc, setDoc] = useState("");
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [detail] = useData(() => (open ? api<{ spec: Spec }>("GET", `/api/specs/${open}`) : Promise.resolve(null)), [open]);

  const upload = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("POST", "/api/specs", { name, document: doc });
      setName("");
      setDoc("");
      reload();
    } catch (x) {
      setErr(x);
    }
  };
  const readFile = async (file: File | undefined) => {
    if (!file) return;
    setDoc(await file.text());
    if (!name) setName(file.name.replace(/\.(ya?ml|json)$/i, ""));
  };

  return (
    <div className="stack">
      <div className="page-head"><h1>OpenAPI specifications</h1></div>
      <ErrorBox error={error} />
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        <div className="card table-wrap" style={{ padding: 0 }}>
          <table>
            <thead><tr><th>#</th><th>Name</th><th>OpenAPI</th><th>Uploaded</th><th /></tr></thead>
            <tbody>
              {data?.specs.map((s) => (
                <tr key={s.id} className={`clickable ${open === s.id ? "selected" : ""}`} onClick={() => setOpen(s.id)}>
                  <td className="muted">{s.id}</td>
                  <td>{s.name}<div className="small muted">{s.title} {s.specVersion}</div></td>
                  <td>{s.openapiVersion}</td>
                  <td className="small">{fmtTime(s.createdAt)}</td>
                  <td>
                    <button className="link small danger" onClick={(e) => { e.stopPropagation(); api("DELETE", `/api/specs/${s.id}`).then(reload, setErr); }}>Delete</button>
                  </td>
                </tr>
              ))}
              {data?.specs.length === 0 && <tr><td colSpan={5} className="muted">No specs uploaded.</td></tr>}
            </tbody>
          </table>
          {detail?.spec && (
            <div style={{ padding: 14 }}>
              <h3>Operations in {detail.spec.name}</h3>
              {detail.spec.operations?.map((o) => (
                <div key={`${o.method}${o.path}`} className="small"><span className="pill">{o.method}</span> <code>{o.path}</code> {o.summary && <span className="muted">· {o.summary}</span>}</div>
              ))}
            </div>
          )}
        </div>
        <form className="card stack" onSubmit={upload}>
          <h2>Upload a spec</h2>
          <p className="hint" style={{ margin: 0 }}>OpenAPI 3.0.x or 3.1.x, JSON or YAML. Only local <code>$ref</code>s are allowed.</p>
          <ErrorBox error={err} />
          <label className="field">Name<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field">File<input type="file" accept=".yaml,.yml,.json" onChange={(e) => readFile(e.target.files?.[0])} /></label>
          <label className="field">…or paste<textarea required value={doc} onChange={(e) => setDoc(e.target.value)} style={{ minHeight: 200 }} /></label>
          <div><button className="primary">Upload</button></div>
        </form>
      </div>
      {data && data.specs.length >= 1 && <SpecCompare specs={data.specs} onMigrated={reload} />}
    </div>
  );
}

interface Channel { id: number; name: string; url: string; enabled: boolean; createdAt: string }
interface Delivery { id: number; channelName: string; incidentId: number; event: string; status: string; attempts: number; lastError: string | null; createdAt: string; deliveredAt: string | null }

export function Notifications() {
  const [channels, error, reload] = useData(() => api<{ channels: Channel[] }>("GET", "/api/notification-channels"), []);
  const [deliveries] = useData(() => api<{ notifications: Delivery[] }>("GET", "/api/notifications"), [], 5000);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const r = await api<{ signingSecret: string }>("POST", "/api/notification-channels", { name, url });
      setSecret(r.signingSecret);
      setName("");
      setUrl("");
      reload();
    } catch (x) {
      setErr(x);
    }
  };

  return (
    <div className="stack">
      <div className="page-head"><h1>Notifications</h1></div>
      <ErrorBox error={error} />
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        <div className="card">
          <h2>Webhook channels</h2>
          <p className="hint">Each incident opening and resolution is POSTed once to every enabled channel, signed with HMAC-SHA256 (<code>X-ContractPulse-Signature: t=…,v1=…</code>).</p>
          {channels?.channels.map((c) => (
            <div key={c.id} className="row" style={{ borderTop: "1px solid var(--border)", padding: "8px 0" }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong>{c.name}</strong>
                <div className="small muted" style={{ wordBreak: "break-all" }}>{c.url}</div>
              </div>
              <button onClick={() => api("PATCH", `/api/notification-channels/${c.id}`, { enabled: !c.enabled }).then(reload, setErr)}>{c.enabled ? "Disable" : "Enable"}</button>
              <button className="danger" onClick={() => api("DELETE", `/api/notification-channels/${c.id}`).then(reload, setErr)}>Delete</button>
            </div>
          ))}
          {channels?.channels.length === 0 && <div className="muted">No channels.</div>}
        </div>
        <form className="card stack" onSubmit={create}>
          <h2>Add webhook</h2>
          <ErrorBox error={err} />
          {secret && (
            <div className="card" style={{ background: "var(--surface-2)" }}>
              <strong>Signing secret: shown only once</strong>
              <pre style={{ marginTop: 6 }}>{secret}</pre>
              <button type="button" className="link small" onClick={() => setSecret(null)}>I’ve stored it</button>
            </div>
          )}
          <label className="field">Name<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field">URL<input required placeholder="https://hooks.example.com/contractpulse" value={url} onChange={(e) => setUrl(e.target.value)} /></label>
          <div><button className="primary">Add channel</button></div>
        </form>
      </div>
      <div className="card table-wrap" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>#</th><th>Event</th><th>Incident</th><th>Channel</th><th>Status</th><th>Attempts</th><th>Last error</th><th>Created</th></tr></thead>
          <tbody>
            {deliveries?.notifications.map((d) => (
              <tr key={d.id}>
                <td className="muted">{d.id}</td>
                <td><code>{d.event}</code></td>
                <td><a href={`#/incidents/${d.incidentId}`}>#{d.incidentId}</a></td>
                <td>{d.channelName}</td>
                <td><StatusBadge status={d.status === "delivered" ? "passed" : d.status === "failed" ? "failed" : "degraded"} label={d.status} /></td>
                <td>{d.attempts}</td>
                <td className="small muted">{d.lastError ?? "—"}</td>
                <td className="small">{fmtTime(d.createdAt)}</td>
              </tr>
            ))}
            {deliveries?.notifications.length === 0 && <tr><td colSpan={8} className="muted">No deliveries yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
