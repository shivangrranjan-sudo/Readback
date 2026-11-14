import { useCallback, useEffect, useRef, useState } from "react";
import type { CheckStatus } from "./api.ts";
import { liveConnected, subscribeLive } from "./live.ts";

/** Tiny hash router: "#/monitors/3" -> ["monitors", "3"]. */
export function useRoute(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export const navigate = (path: string) => {
  window.location.hash = path;
};

/**
 * Load data, optionally keeping it fresh. Returns [data, error, reload].
 *
 * With `pollMs`, the data reloads the moment the server announces a change
 * (live updates, see live.ts). Polling stays as the safety net: at `pollMs`
 * while the live stream is down, and only every 30s while it is up.
 */
export function useData<T>(load: () => Promise<T>, deps: unknown[], pollMs?: number): [T | null, Error | null, () => void] {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useCallback(() => {
    loadRef.current().then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: Error) => setError(e),
    );
  }, []);
  useEffect(() => {
    setData(null);
    reload();
    if (!pollMs) return;
    let lastLoad = Date.now();
    const refresh = () => {
      lastLoad = Date.now();
      reload();
    };
    const unsubscribe = subscribeLive(refresh);
    const t = setInterval(() => {
      if (!liveConnected() || Date.now() - lastLoad >= 30_000) refresh();
    }, pollMs);
    return () => {
      unsubscribe();
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return [data, error, reload];
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "—");

export function duration(fromIso: string, toIso: string | null): string {
  const s = Math.round(((toIso ? new Date(toIso).getTime() : Date.now()) - new Date(fromIso).getTime()) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export const humanize = (kind: string | null | undefined) => (kind ? kind.replace(/_/g, " ") : "");

const ICONS = {
  passed: <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />,
  degraded: <path d="M8 2.5l6 11H2z M8 6.5v3.2 M8 11.6v.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />,
  failed: <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />,
  unknown: <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.8" />,
};

/** Status is always icon + label + color, never color alone. */
export function StatusBadge({ status, label }: { status: CheckStatus | "open" | "resolved" | "disabled" | null; label?: string }) {
  const key = status === "open" ? "failed" : status === "resolved" ? "passed" : status === "disabled" || !status ? "unknown" : status;
  const text = label ?? (status ? status[0]!.toUpperCase() + status.slice(1) : "No checks yet");
  return (
    <span className={`status ${status ?? "unknown"}`}>
      <svg viewBox="0 0 16 16" aria-hidden="true">{ICONS[key]}</svg>
      {text}
    </span>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="error-box">{error instanceof Error ? error.message : String(error)}</div>;
}

/** A placeholder block shown while data loads (shimmers unless reduced motion is preferred). */
export function Skeleton({ height = 16, width = "100%", radius = 8 }: { height?: number; width?: number | string; radius?: number }) {
  return <span className="skeleton" style={{ height, width, borderRadius: radius }} aria-hidden="true" />;
}

/** The current time, re-rendered every `ms` (for countdowns such as "next check in 8s"). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** "in 8s", "in 4m", "due now" for a future timestamp. */
export function timeUntil(iso: string, now: number): string {
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  if (s <= 0) return "due now";
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  return `in ${Math.round(s / 3600)}h`;
}
