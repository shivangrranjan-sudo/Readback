/**
 * Colour theme: follow the system, or force light or dark. The choice is
 * stored in this browser only. public/theme-init.js applies it before first
 * paint; this module changes it at runtime.
 *
 * The palettes themselves live in styles.css: `:root` (light), the
 * prefers-color-scheme block (system dark) and `[data-theme="dark"]`.
 */
import { useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
const KEY = "readback.theme";
const CHANGE_EVENT = "readback:theme";

export function getThemePreference(): ThemePreference {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function setThemePreference(pref: ThemePreference): void {
  const root = document.documentElement;
  // Ease the switch instead of flashing (abrupt brightness jumps are uncomfortable).
  // Skipped automatically under reduced motion: styles.css shortens all transitions.
  root.classList.add("theme-transition");
  if (pref === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", pref);
  window.setTimeout(() => root.classList.remove("theme-transition"), 350);
  try {
    if (pref === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, pref);
  } catch {
    /* storage unavailable: applies to this visit only */
  }
  // After saving, so listeners read the new value: keeps every toggle on the
  // page in sync with a change made elsewhere (e.g. the command palette).
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: pref }));
}

const ICONS: Record<ThemePreference, React.ReactNode> = {
  light: (
    <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" />
    </g>
  ),
  dark: <path d="M13.5 9.6A5.8 5.8 0 0 1 6.4 2.5a5.8 5.8 0 1 0 7.1 7.1z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />,
  system: (
    <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
      <rect x="2" y="2.8" width="12" height="8.4" rx="1.4" />
      <path d="M5.5 13.8h5M8 11.2v2.6" />
    </g>
  ),
};
const LABELS: Record<ThemePreference, string> = { system: "Match system", light: "Light", dark: "Dark" };

/** A three-way switch: System / Light / Dark. */
export function ThemeToggle() {
  const [pref, setPref] = useState<ThemePreference>(getThemePreference);
  // Keep several toggles on one page (and other tabs) in agreement.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === KEY) {
        const next = getThemePreference();
        setPref(next);
        setThemePreference(next);
      }
    };
    const onLocal = (e: Event) => setPref((e as CustomEvent<ThemePreference>).detail ?? getThemePreference());
    window.addEventListener("storage", onStorage);
    window.addEventListener(CHANGE_EVENT, onLocal);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(CHANGE_EVENT, onLocal);
    };
  }, []);

  return (
    <div className="segmented theme-toggle" role="radiogroup" aria-label="Colour theme">
      {(["system", "light", "dark"] as const).map((p) => (
        <button
          key={p}
          role="radio"
          aria-checked={pref === p}
          aria-label={LABELS[p]}
          title={LABELS[p]}
          className={pref === p ? "active" : ""}
          onClick={() => {
            setPref(p);
            setThemePreference(p);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">{ICONS[p]}</svg>
        </button>
      ))}
    </div>
  );
}
