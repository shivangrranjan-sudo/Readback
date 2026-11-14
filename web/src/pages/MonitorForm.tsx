import { useEffect, useRef, useState } from "react";
import { FlaskConical, Trash2 } from "lucide-react";
import { PageHeader } from "../ui.tsx";
import { api, type CheckDetail, type Extraction, type Monitor, type Spec } from "../api.ts";
import { CheckView } from "../components/CheckView.tsx";
import { toast } from "../toast.tsx";
import { ErrorBox, navigate, useData } from "../lib.tsx";

const EXAMPLE_ASSERTIONS = `[
  { "path": "id", "operator": "type", "expected": "number" },
  { "path": "email", "operator": "exists" },
  { "target": "header", "name": "content-type", "operator": "contains", "expected": "json" }
]`;

type AuthType = "none" | "bearer" | "header" | "basic" | "keep";
type SetupMode = "keep" | "none" | "set";
const emptyExtraction = (): Extraction => ({ from: "body", path: "access_token", toHeader: "Authorization", prefix: "Bearer " });

export function MonitorForm({ id }: { id?: number }) {
  const editing = id !== undefined;
  const [specs] = useData(() => api<{ specs: Spec[] }>("GET", "/api/specs"), []);
  const [existing] = useData(() => (editing ? api<{ monitor: Monitor }>("GET", `/api/monitors/${id}`) : Promise.resolve(null)), [id]);

  const [f, setF] = useState({
    name: "",
    url: "",
    method: "GET",
    intervalSeconds: 300,
    timeoutMs: 10000,
    maxRetries: 1,
    failureThreshold: 1,
    recoveryThreshold: 1,
    followRedirects: false,
    driftDetection: true,
    baselineSamples: 5,
    schemaIgnorePaths: "",
    consumedPaths: "",
    expectedStatusCodes: "",
    headers: "{}",
    body: "",
    assertions: "[]",
    specId: "",
    operation: "",
  });
  const [auth, setAuth] = useState<{ type: AuthType; token: string; headerName: string; value: string; username: string; password: string }>({
    type: editing ? "keep" : "none", token: "", headerName: "X-Api-Key", value: "", username: "", password: "",
  });
  const [setup, setSetup] = useState<{ mode: SetupMode; url: string; method: string; body: string; extract: Extraction[] }>({
    mode: editing ? "keep" : "none", url: "", method: "POST", body: "", extract: [emptyExtraction()],
  });
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<CheckDetail | null>(null);
  const resultRef = useRef<HTMLElement>(null);
  // On narrow screens the result sits above the form: bring it into view when it arrives.
  useEffect(() => {
    if (testResult && window.matchMedia("(max-width: 1240px)").matches) resultRef.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }, [testResult]);

  useEffect(() => {
    const m = existing?.monitor;
    if (!m) return;
    setF({
      name: m.name,
      url: m.url,
      method: m.method,
      intervalSeconds: m.intervalSeconds,
      timeoutMs: m.timeoutMs,
      maxRetries: m.maxRetries,
      failureThreshold: m.failureThreshold,
      recoveryThreshold: m.recoveryThreshold,
      followRedirects: m.followRedirects,
      driftDetection: m.driftDetection,
      baselineSamples: m.baselineSamples,
      schemaIgnorePaths: m.schemaIgnorePaths.join(", "),
      consumedPaths: m.consumedPaths.join(", "),
      expectedStatusCodes: m.expectedStatusCodes?.join(", ") ?? "",
      headers: JSON.stringify(m.headers, null, 2),
      body: m.requestBody ?? "",
      assertions: JSON.stringify(m.assertions, null, 2),
      specId: m.openapi ? String(m.openapi.specId) : "",
      operation: m.openapi ? `${m.openapi.method} ${m.openapi.path}` : "",
    });
  }, [existing]);

  const [specDetail] = useData(
    () => (f.specId ? api<{ spec: Spec }>("GET", `/api/specs/${f.specId}`) : Promise.resolve(null)),
    [f.specId],
  );

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((prev) => ({ ...prev, [k]: v }));

  /** The API request body for the current form state, or null (with an error shown) if the form's JSON is invalid. */
  const buildBody = (): Record<string, unknown> | null => {
    setError(null);
    let assertions: unknown, headers: unknown;
    try {
      assertions = JSON.parse(f.assertions || "[]");
      headers = JSON.parse(f.headers || "{}");
    } catch (err) {
      setError(new Error(`Invalid JSON in assertions or headers: ${(err as Error).message}`));
      return null;
    }
    const [opMethod, ...opPath] = f.operation.split(" ");
    const body: Record<string, unknown> = {
      name: f.name,
      url: f.url,
      method: f.method,
      intervalSeconds: Number(f.intervalSeconds),
      timeoutMs: Number(f.timeoutMs),
      maxRetries: Number(f.maxRetries),
      failureThreshold: Number(f.failureThreshold),
      recoveryThreshold: Number(f.recoveryThreshold),
      followRedirects: f.followRedirects,
      driftDetection: f.driftDetection,
      baselineSamples: Number(f.baselineSamples),
      schemaIgnorePaths: f.schemaIgnorePaths.split(",").map((s) => s.trim()).filter(Boolean),
      expectedStatusCodes: f.expectedStatusCodes.trim() ? f.expectedStatusCodes.split(",").map((s) => Number(s.trim())) : null,
      headers,
      body: f.body.trim() ? f.body : null,
      assertions,
      openapi: f.specId && f.operation ? { specId: Number(f.specId), method: opMethod, path: opPath.join(" ") } : null,
      consumedPaths: f.consumedPaths.split(",").map((s) => s.trim()).filter(Boolean),
    };
    if (setup.mode === "none") body.setupStep = null;
    else if (setup.mode === "set") {
      let setupBody: unknown = setup.body.trim() ? setup.body : null;
      try {
        if (typeof setupBody === "string") setupBody = JSON.parse(setupBody);
      } catch {
        /* not JSON: send as a raw string body */
      }
      body.setupStep = {
        url: setup.url,
        method: setup.method,
        body: setupBody,
        extract: setup.extract.map((e) =>
          e.from === "body"
            ? { from: "body", path: e.path ?? "", toHeader: e.toHeader, prefix: e.prefix ?? "" }
            : { from: "header", name: e.name ?? "", toHeader: e.toHeader, prefix: e.prefix ?? "" },
        ),
      };
    }
    if (auth.type === "none") body.auth = null;
    else if (auth.type === "bearer") body.auth = { type: "bearer", token: auth.token };
    else if (auth.type === "header") body.auth = { type: "header", headerName: auth.headerName, value: auth.value };
    else if (auth.type === "basic") body.auth = { type: "basic", username: auth.username, password: auth.password };
    return body;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body = buildBody();
    if (!body) return;
    setSaving(true);
    try {
      const r = editing
        ? await api<{ monitor: Monitor }>("PATCH", `/api/monitors/${id}`, body)
        : await api<{ monitor: Monitor }>("POST", "/api/monitors", body);
      toast(editing ? "Monitor saved" : `Monitor "${r.monitor.name}" created`);
      navigate(`/monitors/${r.monitor.id}`);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  // Run the configuration once without saving. When editing, the server
  // fills in whatever is set to "keep" (stored credentials, login step).
  const test = async () => {
    const body = buildBody();
    if (!body) return;
    // A test doesn't need a name yet; an empty one would fail validation.
    if (!String(body.name ?? "").trim()) delete body.name;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api<{ result: Omit<CheckDetail, "id" | "trigger"> }>("POST", "/api/monitors/test", { ...body, ...(editing ? { monitorId: id } : {}) });
      setTestResult({ ...r.result, id: 0, trigger: "test" });
    } catch (err) {
      setError(err);
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (!editing) return;
    try {
      await api("DELETE", `/api/monitors/${id}`);
      toast("Monitor deleted");
      navigate("/");
    } catch (err) {
      setError(err);
    }
  };
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <form onSubmit={submit}>
      <PageHeader
        crumbs={editing ? [["Monitors", "#/"], [existing?.monitor.name ?? "Monitor", `#/monitors/${id}`]] : [["Monitors", "#/"]]}
        title={editing ? "Edit monitor" : "New monitor"}
        description={editing ? undefined : "Describe the request to make and what a correct answer looks like. Press Test at any point to try it without saving."}
        actions={editing && (confirmDelete
          ? <span className="row"><span className="small">Delete this monitor and all its history?</span><button type="button" className="danger" onClick={remove}>Delete monitor</button><button type="button" className="ghost" onClick={() => setConfirmDelete(false)}>Keep it</button></span>
          : <button type="button" className="ghost danger" onClick={() => setConfirmDelete(true)}><Trash2 aria-hidden="true" /> Delete</button>)}
      />
      <ErrorBox error={error} />

      <div className={`form-layout${testResult ? "" : " no-result"}`}>
      <div className="card" style={{ padding: "6px 24px" }}>

      <section className="form-section">
        <header><h2>Request</h2><p>What to call, and how often.</p></header>
        <div>
        <div className="form-grid">
          <label className="field">Name<input required value={f.name} onChange={(e) => set("name", e.target.value)} /></label>
          <label className="field" style={{ gridColumn: "span 2" }}>URL<input required placeholder="https://api.example.com/users/1" value={f.url} onChange={(e) => set("url", e.target.value)} /></label>
          <label className="field">Method
            <select value={f.method} onChange={(e) => set("method", e.target.value)}>
              {["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((m) => <option key={m}>{m}</option>)}
            </select>
          </label>
          <label className="field">Interval (seconds)<input type="number" min={10} value={f.intervalSeconds} onChange={(e) => set("intervalSeconds", Number(e.target.value))} /></label>
          <label className="field">Timeout (ms)<input type="number" min={100} max={60000} value={f.timeoutMs} onChange={(e) => set("timeoutMs", Number(e.target.value))} /></label>
          <label className="field">Retries on transient errors<input type="number" min={0} max={5} value={f.maxRetries} onChange={(e) => set("maxRetries", Number(e.target.value))} /></label>
          <label className="field">Expected status codes<input placeholder="blank = any 2xx" value={f.expectedStatusCodes} onChange={(e) => set("expectedStatusCodes", e.target.value)} /></label>
        </div>
        <div className="form-grid" style={{ marginTop: 12 }}>
          <label className="field">Headers (JSON, non-secret)<textarea value={f.headers} onChange={(e) => set("headers", e.target.value)} style={{ minHeight: 80 }} /></label>
          <label className="field">Request body<textarea value={f.body} onChange={(e) => set("body", e.target.value)} style={{ minHeight: 80 }} placeholder="optional" /></label>
        </div>
        <label className="check" style={{ marginTop: 10 }}><input type="checkbox" checked={f.followRedirects} onChange={(e) => set("followRedirects", e.target.checked)} /> Follow redirects (each hop is re-validated)</label>
        </div>
      </section>

      <section className="form-section">
        <header><h2>Authentication</h2><p>Encrypted at rest (AES-256-GCM) and never returned by the API.</p></header>
        <div>
        <div className="form-grid">
          <label className="field">Type
            <select value={auth.type} onChange={(e) => setAuth({ ...auth, type: e.target.value as AuthType })}>
              {editing && <option value="keep">Keep current ({existing?.monitor.auth?.type ?? "none"})</option>}
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="header">API key header</option>
              <option value="basic">Basic auth</option>
            </select>
          </label>
          {auth.type === "bearer" && <label className="field">Token<input type="password" autoComplete="off" value={auth.token} onChange={(e) => setAuth({ ...auth, token: e.target.value })} /></label>}
          {auth.type === "header" && <>
            <label className="field">Header name<input value={auth.headerName} onChange={(e) => setAuth({ ...auth, headerName: e.target.value })} /></label>
            <label className="field">Value<input type="password" autoComplete="off" value={auth.value} onChange={(e) => setAuth({ ...auth, value: e.target.value })} /></label>
          </>}
          {auth.type === "basic" && <>
            <label className="field">Username<input autoComplete="off" value={auth.username} onChange={(e) => setAuth({ ...auth, username: e.target.value })} /></label>
            <label className="field">Password<input type="password" autoComplete="off" value={auth.password} onChange={(e) => setAuth({ ...auth, password: e.target.value })} /></label>
          </>}
        </div>
        </div>
      </section>

      <section className="form-section">
        <header><h2>Contract</h2><p>What a correct response must contain: an OpenAPI operation, your own assertions, or both.</p></header>
        <div>
        <div className="form-grid">
          <label className="field">OpenAPI spec
            <select value={f.specId} onChange={(e) => { set("specId", e.target.value); set("operation", ""); }}>
              <option value="">None</option>
              {specs?.specs.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.title ?? "untitled"} {s.specVersion ?? ""})</option>)}
            </select>
          </label>
          {f.specId && (
            <label className="field">Operation
              <select required value={f.operation} onChange={(e) => set("operation", e.target.value)}>
                <option value="">Select…</option>
                {specDetail?.spec.operations?.map((o) => (
                  <option key={`${o.method} ${o.path}`} value={`${o.method} ${o.path}`}>{o.method} {o.path}{o.summary ? ` (${o.summary})` : ""}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        <label className="field" style={{ marginTop: 12 }}>
          Assertions (JSON)
          <textarea value={f.assertions} onChange={(e) => set("assertions", e.target.value)} />
        </label>
        <div className="hint">
          Paths: <code>a.b</code>, <code>items[0].id</code>, <code>items[*].id</code>. Body operators: exists, notExists, type, equals, notEquals,
          oneOf, gt/gte/lt/lte, minLength/maxLength. Also <code>{`{"target":"status"|"header"|"latency", …}`}</code>.{" "}
          <button type="button" className="link small" onClick={() => set("assertions", EXAMPLE_ASSERTIONS)}>Insert example</button>
        </div>
        </div>
      </section>

      <section className="form-section">
        <header><h2>Setup step (log in first)</h2><p>For APIs behind a login: runs before every check and injects values from its response as headers. The body is a secret, and extracted tokens are never stored.</p></header>
        <div>
        <div className="form-grid">
          <label className="field">Setup step
            <select value={setup.mode} onChange={(e) => setSetup({ ...setup, mode: e.target.value as SetupMode })}>
              {editing && <option value="keep">Keep current ({existing?.monitor.setupStep ? `${existing.monitor.setupStep.method} ${existing.monitor.setupStep.url}` : "none"})</option>}
              <option value="none">None</option>
              <option value="set">{editing ? "Replace with…" : "Log in before each check"}</option>
            </select>
          </label>
        </div>
        {setup.mode === "set" && (
          <div className="stack" style={{ marginTop: 12 }}>
            <div className="form-grid">
              <label className="field" style={{ gridColumn: "span 2" }}>Login URL
                <input required placeholder="https://api.example.com/auth/login" value={setup.url} onChange={(e) => setSetup({ ...setup, url: e.target.value })} />
              </label>
              <label className="field">Method
                <select value={setup.method} onChange={(e) => setSetup({ ...setup, method: e.target.value })}>
                  {["POST", "GET", "PUT", "PATCH"].map((m) => <option key={m}>{m}</option>)}
                </select>
              </label>
            </div>
            <label className="field">Request body (JSON or text, secret)
              <textarea style={{ minHeight: 70 }} placeholder='{"username": "svc-monitor", "password": "…"}' value={setup.body} onChange={(e) => setSetup({ ...setup, body: e.target.value })} />
            </label>
            <div>
              <div className="small" style={{ color: "var(--text-secondary)", marginBottom: 6 }}>Inject into the monitored request</div>
              {setup.extract.map((x, i) => {
                const upd = (patch: Partial<Extraction>) => setSetup({ ...setup, extract: setup.extract.map((e, k) => (k === i ? { ...e, ...patch } : e)) });
                return (
                  <div key={i} className="extract-row" style={{ marginBottom: 8 }}>
                    <label className="field">From
                      <select value={x.from} onChange={(e) => upd({ from: e.target.value as "body" | "header" })}>
                        <option value="body">JSON body</option>
                        <option value="header">Header</option>
                      </select>
                    </label>
                    {x.from === "body"
                      ? <label className="field">Path<input value={x.path ?? ""} onChange={(e) => upd({ path: e.target.value })} placeholder="access_token" /></label>
                      : <label className="field">Header name<input value={x.name ?? ""} onChange={(e) => upd({ name: e.target.value })} placeholder="X-Session-Id" /></label>}
                    <label className="field">Into header<input value={x.toHeader} onChange={(e) => upd({ toHeader: e.target.value })} /></label>
                    <label className="field">Prefix<input value={x.prefix ?? ""} onChange={(e) => upd({ prefix: e.target.value })} placeholder="Bearer " /></label>
                    <button type="button" disabled={setup.extract.length === 1} onClick={() => setSetup({ ...setup, extract: setup.extract.filter((_, k) => k !== i) })}>Remove</button>
                  </div>
                );
              })}
              {setup.extract.length < 5 && (
                <button type="button" className="link small" onClick={() => setSetup({ ...setup, extract: [...setup.extract, emptyExtraction()] })}>+ Add another value</button>
              )}
            </div>
          </div>
        )}
        </div>
      </section>

      <section className="form-section">
        <header><h2>Schema drift & incidents</h2><p>How strict to be about shape changes, and how many failures it takes to open or close an incident.</p></header>
        <div>
        <div className="form-grid">
          <label className="check"><input type="checkbox" checked={f.driftDetection} onChange={(e) => set("driftDetection", e.target.checked)} /> Detect schema drift (inferred baseline)</label>
          <label className="field">Learn baseline from N healthy responses<input type="number" min={1} max={100} value={f.baselineSamples} onChange={(e) => set("baselineSamples", Number(e.target.value))} /></label>
          <label className="field">Ignore paths (comma-separated)<input placeholder="meta, items[*].updatedAt" value={f.schemaIgnorePaths} onChange={(e) => set("schemaIgnorePaths", e.target.value)} /></label>
          <label className="field">Consumed fields (comma-separated)
            <input placeholder="id, email, items[*].price" value={f.consumedPaths} onChange={(e) => set("consumedPaths", e.target.value)} />
            <span className="hint">Fields your client reads. They must be present; changes elsewhere become informational. Blank = whole response.</span>
          </label>
          <label className="field">Open incident after N failures<input type="number" min={1} max={20} value={f.failureThreshold} onChange={(e) => set("failureThreshold", Number(e.target.value))} /></label>
          <label className="field">Resolve after N successes<input type="number" min={1} max={20} value={f.recoveryThreshold} onChange={(e) => set("recoveryThreshold", Number(e.target.value))} /></label>
        </div>
        </div>
      </section>
      </div>

      {testResult && (
        <aside className="card form-side" ref={resultRef} aria-label="Test result">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>Test result</h2>
            <button type="button" className="link small" onClick={() => setTestResult(null)}>Dismiss</button>
          </div>
          <p className="hint">One attempt with the settings on the left, no retries. Nothing was saved, so no incident or alert can result from it.</p>
          <CheckView check={testResult} />
        </aside>
      )}
      </div>

      <div className="action-bar">
        <span className="hint hide-sm">{testResult ? `Last test: ${testResult.status}` : "Nothing is saved until you press Save."}</span>
        <div className="spacer" />
        <button type="button" className="ghost" onClick={() => history.back()}>Cancel</button>
        <button type="button" onClick={test} disabled={testing || !f.url.trim()} title="Send the request once and show the result. Nothing is saved.">
          <FlaskConical aria-hidden="true" /> {testing ? "Testing…" : "Test"}
        </button>
        <button className="primary" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Create monitor"}</button>
      </div>
    </form>
  );
}
