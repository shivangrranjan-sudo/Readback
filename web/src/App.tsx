import { useEffect, useState } from "react";
import { api, getToken, onUnauthorized, setToken } from "./api.ts";
import { ErrorBox, useRoute } from "./lib.tsx";
import { IncidentDetail, IncidentList } from "./pages/Incidents.tsx";
import { MonitorDetail } from "./pages/MonitorDetail.tsx";
import { MonitorForm } from "./pages/MonitorForm.tsx";
import { Overview } from "./pages/Overview.tsx";
import { Notifications, Specs } from "./pages/Settings.tsx";
import { Maintenance } from "./pages/Maintenance.tsx";
import { System } from "./pages/System.tsx";

function Login({ onLogin }: { onLogin: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<unknown>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api("GET", "/api/monitors", undefined, value);
      setToken(value);
      onLogin();
    } catch (err) {
      setError((err as { status?: number }).status === 401 ? new Error("That token was rejected.") : err);
    }
  };
  return (
    <form className="card login stack" onSubmit={submit}>
      <div className="brand"><Logo /> ContractPulse</div>
      <p className="muted" style={{ margin: 0 }}>Enter the API token configured on the server (<code>API_TOKEN</code>).</p>
      <ErrorBox error={error} />
      <input type="password" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="API token" />
      <div><button className="primary">Sign in</button></div>
    </form>
  );
}

const Logo = () => (
  <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="7" fill="var(--accent)" />
    <path d="M5 17h6l3-8 4 14 3-6h6" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function App() {
  const [authed, setAuthed] = useState(() => Boolean(getToken()));
  const route = useRoute();
  useEffect(() => onUnauthorized(() => { setToken(null); setAuthed(false); }), []);

  if (!authed) return <div className="shell"><Login onLogin={() => setAuthed(true)} /></div>;

  const [section, idRaw, sub] = route;
  const id = idRaw && /^\d+$/.test(idRaw) ? Number(idRaw) : undefined;
  let page;
  if (section === "monitors" && idRaw === "new") page = <MonitorForm />;
  else if (section === "monitors" && id && sub === "edit") page = <MonitorForm key={`edit-${id}`} id={id} />;
  else if (section === "monitors" && id) page = <MonitorDetail key={id} id={id} />;
  else if (section === "incidents" && id) page = <IncidentDetail key={id} id={id} />;
  else if (section === "incidents") page = <IncidentList />;
  else if (section === "specs") page = <Specs />;
  else if (section === "notifications") page = <Notifications />;
  else if (section === "maintenance") page = <Maintenance />;
  else if (section === "system") page = <System />;
  else page = <Overview />;

  const nav = [
    ["", "Monitors"],
    ["incidents", "Incidents"],
    ["specs", "Specs"],
    ["notifications", "Notifications"],
    ["maintenance", "Maintenance"],
    ["system", "System"],
  ] as const;

  return (
    <div className="shell">
      <header className="topbar">
        <a href="#/" className="brand"><Logo /> ContractPulse</a>
        <nav className="nav">
          {nav.map(([path, label]) => (
            <a key={path} href={`#/${path}`} className={(section ?? "") === path || (path === "" && section === "monitors") ? "active" : ""}>{label}</a>
          ))}
        </nav>
        <div className="spacer" />
        <button className="link small" onClick={() => { setToken(null); setAuthed(false); }}>Sign out</button>
      </header>
      {page}
    </div>
  );
}
