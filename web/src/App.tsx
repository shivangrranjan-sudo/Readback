import { useCallback, useEffect, useId, useRef, useState } from "react";
import { BellRing, FileJson2, Globe, LayoutList, Menu, Search, ServerCog, Siren, Wrench, X } from "lucide-react";
import { api, getToken, onUnauthorized, setToken, type DashboardMonitor } from "./api.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ErrorBox, navigate, useData, useRoute } from "./lib.tsx";
import { IncidentDetail, IncidentList } from "./pages/Incidents.tsx";
import { Maintenance } from "./pages/Maintenance.tsx";
import { MonitorDetail } from "./pages/MonitorDetail.tsx";
import { MonitorForm } from "./pages/MonitorForm.tsx";
import { Overview } from "./pages/Overview.tsx";
import { Notifications, Specs } from "./pages/Settings.tsx";
import { StatusPage } from "./pages/StatusPage.tsx";
import { System } from "./pages/System.tsx";
import { ThemeToggle } from "./theme.tsx";
import { ReturnNotice } from "./components/ReturnNotice.tsx";
import { Toaster } from "./toast.tsx";
import { ContractArt } from "./ui.tsx";

/**
 * The mark: an R whose top stroke is a return arrow, a message read back.
 * In the page it is drawn in ink (inverts with the theme) to match the monochrome UI;
 * the blue version is the browser-tab icon (web/public/favicon.svg) and docs/brand/readback-mark.svg.
 */
export const Logo = ({ size = 22 }: { size?: number }) => {
  const clip = `${useId().replace(/:/g, "")}c`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <rect width="32" height="26" />
        </clipPath>
      </defs>
      <rect width="32" height="32" rx="8" fill="var(--ink)" />
      <path d="M11.9 10.5H18.9a4.5 4.5 0 0 1 0 9H12.7" fill="none" stroke="var(--ink-text)" strokeWidth="3.4" strokeLinejoin="round" />
      <g clipPath={`url(#${clip})`} fill="none" stroke="var(--ink-text)" strokeWidth="3.4">
        <path d="M12.7 17.8V29" />
        <path d="M16.5 19.1L26 29" />
      </g>
      <path d="M6.5 10.5L12.5 5.9V15.1Z" fill="var(--ink-text)" />
    </svg>
  );
};

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const ModKey = () => <kbd>{isMac ? "⌘" : "Ctrl"}</kbd>;

/** True when keystrokes belong to a text field, so single-key shortcuts must not fire. */
const typingInField = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
};

function Login({ onLogin }: { onLogin: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("GET", "/api/monitors", undefined, value.trim());
      setToken(value.trim());
      onLogin();
    } catch (err) {
      const status = (err as { status?: number }).status;
      setError(
        status === 401
          ? new Error("That token doesn't match API_TOKEN on the server. Check .env and try again.")
          : status === 429
            ? new Error("Too many wrong tokens from this address. Wait a minute, then try again.")
            : err,
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="login-page">
      <form className="card login" onSubmit={submit}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="sidebar-brand" style={{ padding: 0 }}><Logo /> Readback</span>
          <ThemeToggle />
        </div>
        <div className="login-art"><ContractArt width={240} /></div>
        <div>
          <h1>Sign in</h1>
          <p className="muted" style={{ margin: "4px 0 0" }}>Know the moment an API stops keeping its promises. Paste the <code>API_TOKEN</code> from the server's <code>.env</code>.</p>
        </div>
        <ErrorBox error={error} />
        <label className="field">
          API token
          <input type="password" autoFocus={!window.matchMedia("(pointer: coarse)").matches} autoComplete="current-password" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} required />
        </label>
        <button className="primary" disabled={busy || !value.trim()}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </main>
  );
}

const NAV = [
  { path: "", label: "Monitors", icon: <LayoutList /> },
  { path: "incidents", label: "Incidents", icon: <Siren /> },
  { path: "specs", label: "OpenAPI specs", icon: <FileJson2 /> },
  { path: "notifications", label: "Notifications", icon: <BellRing /> },
  { path: "maintenance", label: "Maintenance", icon: <Wrench /> },
  { path: "system", label: "System", icon: <ServerCog /> },
] as const;

const TITLES: Record<string, string> = {
  "": "Monitors", monitors: "Monitors", incidents: "Incidents", specs: "OpenAPI specs",
  notifications: "Notifications", maintenance: "Maintenance", system: "System",
};

function Shell({ onSignOut }: { onSignOut: () => void }) {
  const route = useRoute();
  const [section = "", idRaw, sub] = route;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);

  // One summary feeds the sidebar counts, the tab title and the palette's monitor list.
  // (The Monitors page asks for the same data; api() shares the in-flight request.)
  const [dash] = useData(() => api<{ monitors: DashboardMonitor[] }>("GET", "/api/dashboard"), [], 15000);
  const monitors = dash?.monitors ?? [];
  const openIncidents = monitors.filter((m) => m.openIncident).length;
  const openDrifts = monitors.reduce((n, m) => n + m.openDrifts, 0);

  const closePalette = useCallback(() => setPaletteOpen(false), []);

  // Global shortcuts: Ctrl/⌘K anywhere; single keys only outside text fields.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || typingInField(e) || paletteOpen) return;
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        navigate("/monitors/new");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paletteOpen]);

  // Close the mobile drawer on navigation and on Escape; move focus into it when it opens.
  useEffect(() => setDrawerOpen(false), [route.join("/")]);
  useEffect(() => {
    if (!drawerOpen) return;
    sidebarRef.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDrawerOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  // Tab title: where you are, plus the open-incident count so a background tab still tells you.
  useEffect(() => {
    const page = TITLES[section] ?? "Readback";
    document.title = `${openIncidents ? `(${openIncidents}) ` : ""}${page} – Readback`;
  }, [section, openIncidents]);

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

  const current = section === "monitors" ? "" : section;
  const count = (path: string) => {
    if (path === "" && monitors.length) return <span className="nav-count">{monitors.length}</span>;
    if (path === "incidents" && openIncidents) return <span className="nav-count alert" aria-label={`${openIncidents} open`}>{openIncidents}</span>;
    return null;
  };

  return (
    <div className="app">
      {/* A button, not href="#main": the hash is the router, a fragment link would navigate away. */}
      <button className="skip-link" onClick={() => document.getElementById("main")?.focus()}>Skip to content</button>

      <div className="mobile-bar">
        <button className="ghost icon" aria-label="Open navigation" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}><Menu /></button>
        <a href="#/" className="sidebar-brand"><Logo /> Readback</a>
        <div className="spacer" />
        <button className="ghost icon" aria-label="Search" onClick={() => setPaletteOpen(true)}><Search /></button>
      </div>
      <div className="drawer-scrim" data-open={drawerOpen} onClick={() => setDrawerOpen(false)} />

      <aside className="sidebar" ref={sidebarRef} data-open={drawerOpen} aria-label="Main navigation">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
          <a href="#/" className="sidebar-brand"><Logo /> Readback</a>
          {drawerOpen && <button className="ghost icon" aria-label="Close navigation" onClick={() => setDrawerOpen(false)}><X /></button>}
        </div>
        <button className="search-trigger" onClick={() => setPaletteOpen(true)}>
          <Search aria-hidden="true" style={{ width: 15, height: 15 }} /> Search or jump to…
          <span className="kbd-group"><ModKey /><kbd>K</kbd></span>
        </button>
        <nav className="nav-section">
          {NAV.map((n) => (
            <a key={n.path} href={`#/${n.path}`} className="nav-link" aria-current={current === n.path ? "page" : undefined}>
              {n.icon}
              {n.label}
              {n.path === "" && openDrifts > 0 ? <span className="nav-count warn" title={`${openDrifts} schema drift(s) to review`}>{openDrifts} drift</span> : count(n.path)}
            </a>
          ))}
        </nav>
        <div className="nav-section">
          <div className="nav-heading">Share</div>
          <a href="#/status" target="_blank" rel="noopener" className="nav-link"><Globe /> Public status page</a>
        </div>
        <div className="sidebar-foot">
          <div className="sidebar-foot-row">
            <ThemeToggle />
            <button className="ghost" style={{ padding: "4px 8px", fontSize: 13 }} onClick={onSignOut}>Sign out</button>
          </div>
        </div>
      </aside>

      <main className="main" id="main" tabIndex={-1}>
        <div className="main-inner">{page}</div>
      </main>

      <CommandPalette open={paletteOpen} onClose={closePalette} monitors={monitors} onSignOut={onSignOut} />
      <Toaster />
      <ReturnNotice />
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState(() => Boolean(getToken()));
  const route = useRoute();
  useEffect(() => onUnauthorized(() => { setToken(null); setAuthed(false); }), []);
  const signOut = useCallback(() => {
    setToken(null);
    setAuthed(false);
  }, []);

  // The status page is public: it must render without a token.
  if (route[0] === "status") return <StatusPage />;
  if (!authed) return <Login onLogin={() => setAuthed(true)} />;
  return <Shell onSignOut={signOut} />;
}
