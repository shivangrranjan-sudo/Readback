import { useState } from "react";
import { api, type Spec } from "../api.ts";
import { toast } from "../toast.tsx";
import { ErrorBox, fmtTime, StatusBadge, useData } from "../lib.tsx";
import { PageHeader } from "../ui.tsx";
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
      toast(`Spec "${name}" uploaded`);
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
      <PageHeader
        title="OpenAPI specs"
        description="Upload an API's OpenAPI document to validate live responses against it, and compare versions before you ship one."
      />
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
                    <button className="link small danger" onClick={(e) => { e.stopPropagation(); if (confirm(`Delete the spec "${s.name}"? Monitors validating against it must be moved to another spec first.`)) api("DELETE", `/api/specs/${s.id}`).then(() => { toast("Spec deleted"); reload(); }, setErr); }}>Delete</button>
                  </td>
                </tr>
              ))}
              {data?.specs.length === 0 && <tr><td colSpan={5} className="muted" style={{ padding: "20px 12px" }}>No specs yet. Upload one on the right to validate monitors against it.</td></tr>}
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
          <div><button className="primary">Upload spec</button></div>
        </form>
      </div>
      {data && data.specs.length >= 1 && <SpecCompare specs={data.specs} onMigrated={reload} />}
    </div>
  );
}

interface Channel { id: number; name: string; kind: "webhook" | "slack" | "discord"; url: string; enabled: boolean; createdAt: string }
const KIND_LABEL = { webhook: "Generic webhook (signed JSON)", slack: "Slack", discord: "Discord" } as const;
interface Delivery { id: number; channelName: string; incidentId: number; event: string; status: string; attempts: number; lastError: string | null; createdAt: string; deliveredAt: string | null }

export function Notifications() {
  const [channels, error, reload] = useData(() => api<{ channels: Channel[] }>("GET", "/api/notification-channels"), []);
  const [deliveries] = useData(() => api<{ notifications: Delivery[] }>("GET", "/api/notifications"), [], 5000);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [kind, setKind] = useState<Channel["kind"]>("webhook");
  const [secret, setSecret] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const r = await api<{ signingSecret: string }>("POST", "/api/notification-channels", { name, url, kind });
      // Slack and Discord don't verify signatures, so there is nothing to store.
      setSecret(kind === "webhook" ? r.signingSecret : null);
      toast(`Channel "${name}" added`);
      setName("");
      setUrl("");
      reload();
    } catch (x) {
      setErr(x);
    }
  };

  return (
    <div className="stack">
      <PageHeader
        title="Notifications"
        description="Where alerts go when an incident opens or resolves: Slack, Discord, or any webhook you run."
      />
      <ErrorBox error={error} />
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        <div className="card">
          <h2>Channels</h2>
          <p className="hint">Each incident opening and resolution is sent once to every enabled channel. Slack and Discord get a formatted message; generic webhooks get the event as JSON, signed with HMAC-SHA256 (<code>X-Readback-Signature: t=…,v1=…</code>).</p>
          {channels?.channels.map((c) => (
            <div key={c.id} className="row" style={{ borderTop: "1px solid var(--border)", padding: "8px 0" }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong>{c.name}</strong> <span className="pill">{c.kind}</span>
                <div className="small muted" style={{ wordBreak: "break-all" }}>{c.url}</div>
              </div>
              <button onClick={() => api("PATCH", `/api/notification-channels/${c.id}`, { enabled: !c.enabled }).then(reload, setErr)}>{c.enabled ? "Disable" : "Enable"}</button>
              <button className="danger" onClick={() => confirm(`Delete the channel "${c.name}"? Alerts will stop going to it.`) && api("DELETE", `/api/notification-channels/${c.id}`).then(() => { toast("Channel deleted"); reload(); }, setErr)}>Delete</button>
            </div>
          ))}
          {channels?.channels.length === 0 && <div className="muted">No channels.</div>}
        </div>
        <form className="card stack" onSubmit={create}>
          <h2>Add channel</h2>
          <ErrorBox error={err} />
          {secret && (
            <div className="card" style={{ background: "var(--surface-2)" }}>
              <strong>Signing secret: shown only once</strong>
              <pre style={{ marginTop: 6 }}>{secret}</pre>
              <button type="button" className="link small" onClick={() => setSecret(null)}>I’ve stored it</button>
            </div>
          )}
          <label className="field">Name<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field">Type
            <select value={kind} onChange={(e) => setKind(e.target.value as Channel["kind"])}>
              {(Object.keys(KIND_LABEL) as Channel["kind"][]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </label>
          <label className="field">{kind === "webhook" ? "URL" : "Incoming webhook URL"}
            <input required placeholder={kind === "slack" ? "https://hooks.slack.com/services/…" : kind === "discord" ? "https://discord.com/api/webhooks/…" : "https://hooks.example.com/readback"} value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <div><button className="primary">Add channel</button></div>
        </form>
      </div>
      <h2 style={{ margin: "8px 0 -4px" }}>Delivery log</h2>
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
