/**
 * Command palette (Ctrl/⌘K): jump to any page or monitor, or run an action,
 * without leaving the keyboard.
 *
 * Accessibility: a modal dialog containing a combobox that controls a
 * listbox. Arrow keys move the active option (announced via
 * aria-activedescendant), Enter runs it, Escape closes and focus returns to
 * where it was. Opening scales from the top edge (where it is anchored) and
 * closing reverses the same path; reduced motion makes both a fade.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  BellRing,
  FileJson2,
  Globe,
  LayoutList,
  LogOut,
  Monitor as MonitorIcon,
  Moon,
  Play,
  Plus,
  Search,
  ServerCog,
  Siren,
  Sun,
  Wrench,
} from "lucide-react";
import { api, type DashboardMonitor } from "../api.ts";
import { navigate } from "../lib.tsx";
import { setThemePreference } from "../theme.tsx";
import { toast } from "../toast.tsx";

interface Command {
  id: string;
  group: "Go to" | "Monitors" | "Actions";
  label: string;
  hint?: string;
  icon: ReactNode;
  /** Extra words that should match (e.g. the URL). */
  keywords?: string;
  run: () => void;
}

/** Case-insensitive match on words: every typed word must appear somewhere. Earlier matches rank higher. */
function score(cmd: Command, query: string): number {
  if (!query) return 1;
  const hay = `${cmd.label} ${cmd.keywords ?? ""} ${cmd.group}`.toLowerCase();
  let total = 0;
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = hay.indexOf(word);
    if (at < 0) return 0;
    total += at === 0 ? 3 : cmd.label.toLowerCase().includes(word) ? 2 : 1;
  }
  return total;
}

export function CommandPalette({
  open,
  onClose,
  monitors,
  onSignOut,
}: {
  open: boolean;
  onClose: () => void;
  monitors: DashboardMonitor[];
  onSignOut: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const listId = useId();

  const commands = useMemo<Command[]>(() => {
    const go = (path: string) => () => navigate(path);
    const pages: Command[] = [
      { id: "go-monitors", group: "Go to", label: "Monitors", icon: <LayoutList />, run: go("/") },
      { id: "go-incidents", group: "Go to", label: "Incidents", icon: <Siren />, run: go("/incidents") },
      { id: "go-specs", group: "Go to", label: "OpenAPI specs", keywords: "contracts schema", icon: <FileJson2 />, run: go("/specs") },
      { id: "go-notifications", group: "Go to", label: "Notifications", keywords: "alerts slack discord webhook channels", icon: <BellRing />, run: go("/notifications") },
      { id: "go-maintenance", group: "Go to", label: "Maintenance windows", icon: <Wrench />, run: go("/maintenance") },
      { id: "go-system", group: "Go to", label: "System health", keywords: "metrics prometheus", icon: <ServerCog />, run: go("/system") },
    ];
    const monitorItems: Command[] = monitors.map((m) => ({
      id: `monitor-${m.id}`,
      group: "Monitors",
      label: m.name,
      hint: m.url,
      keywords: m.url,
      icon: <Activity />,
      run: go(`/monitors/${m.id}`),
    }));
    const actions: Command[] = [
      { id: "new-monitor", group: "Actions", label: "Create a monitor", keywords: "new add", icon: <Plus />, run: go("/monitors/new") },
      ...monitors.map<Command>((m) => ({
        id: `check-${m.id}`,
        group: "Actions",
        label: `Check ${m.name} now`,
        keywords: `run test ${m.url}`,
        icon: <Play />,
        run: () => {
          toast(`Checking ${m.name}…`, "info");
          api<{ check: { status: string } }>("POST", `/api/monitors/${m.id}/check`).then(
            (r) => toast(`${m.name}: ${r.check.status}`, r.check.status === "failed" ? "error" : "success"),
            (e: Error) => toast(e.message, "error"),
          );
        },
      })),
      { id: "theme-light", group: "Actions", label: "Use light theme", keywords: "appearance", icon: <Sun />, run: () => setThemePreference("light") },
      { id: "theme-dark", group: "Actions", label: "Use dark theme", keywords: "appearance", icon: <Moon />, run: () => setThemePreference("dark") },
      { id: "theme-system", group: "Actions", label: "Match system theme", keywords: "appearance auto", icon: <MonitorIcon />, run: () => setThemePreference("system") },
      { id: "status-page", group: "Actions", label: "Open the public status page", icon: <Globe />, run: () => window.open("#/status", "_blank", "noopener") },
      { id: "sign-out", group: "Actions", label: "Sign out", icon: <LogOut />, run: onSignOut },
    ];
    return [...pages, ...monitorItems, ...actions];
  }, [monitors, onSignOut]);

  const results = useMemo(() => {
    const q = query.trim();
    const scored = commands
      .map((c) => ({ c, s: score(c, q) }))
      // "Check X now" for every monitor is noise until you start typing.
      .filter(({ c, s }) => s > 0 && (q || !c.id.startsWith("check-")));
    const order = { "Go to": 0, Monitors: 1, Actions: 2 } as const;
    // Groups stay together (one heading each); within a group the best match comes first.
    if (q) scored.sort((a, b) => order[a.c.group] - order[b.c.group] || b.s - a.s);
    return scored.map(({ c }) => c).slice(0, 40);
  }, [commands, query]);

  // Open: remember focus, reset, focus the input. Close: give focus back.
  useEffect(() => {
    if (open) {
      restoreFocus.current = document.activeElement as HTMLElement | null;
      setQuery("");
      setActive(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    } else {
      restoreFocus.current?.focus?.();
    }
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const runAt = (i: number) => {
    const cmd = results[i];
    if (!cmd) return;
    onClose();
    cmd.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (results.length ? (a + 1) % results.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (results.length ? (a - 1 + results.length) % results.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      runAt(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      e.preventDefault(); // keep focus inside the dialog
    }
  };

  let lastGroup = "";
  return (
    <>
      <div className="palette-scrim" onClick={onClose} />
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKeyDown}>
        <div className="palette-input">
          <Search aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            placeholder="Search monitors, pages and actions…"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[active] ? `${listId}-${results[active]!.id}` : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd>Esc</kbd>
        </div>
        {results.length === 0 ? (
          <div className="palette-empty">Nothing matches “{query}”.</div>
        ) : (
          <ul className="palette-list" id={listId} role="listbox" ref={listRef} aria-label="Results">
            {results.map((c, i) => {
              const header = c.group !== lastGroup ? c.group : null;
              lastGroup = c.group;
              return (
                <li key={c.id} role="presentation">
                  {header && <div className="palette-group" role="presentation">{header}</div>}
                  <div
                    id={`${listId}-${c.id}`}
                    role="option"
                    aria-selected={i === active}
                    className="palette-item"
                    onMouseMove={() => i !== active && setActive(i)}
                    onClick={() => runAt(i)}
                  >
                    {c.icon}
                    <span>{c.label}</span>
                    {c.hint && <span className="hint-text">{c.hint}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <div className="palette-foot" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span><kbd>Enter</kbd> open</span>
          <span><kbd>N</kbd> new monitor</span>
          <span><kbd>/</kbd> search monitors</span>
        </div>
      </div>
    </>
  );
}
