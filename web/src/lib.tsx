import { useCallback, useEffect, useRef, useState } from "react";
import type { CheckStatus } from "./api.ts";
import { liveConnected, subscribeLive } from "./live.ts";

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

export function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function dayName(t: number, now = Date.now()): string {
  // rounded: DST days are 23 or 25 hours
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return new Date(t).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}

export const clockTime = (t: number, withSeconds = false) =>
  new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });

export const dayTime = (t: number, withSeconds = false, now = Date.now()) => `${dayName(t, now)}, ${clockTime(t, withSeconds)}`;

export function shortWhen(iso: string, withSeconds = true): string {
  const t = new Date(iso).getTime();
  return startOfDay(t) === startOfDay(Date.now()) ? clockTime(t, withSeconds) : dayTime(t, withSeconds);
}

export function timeRange(from: number, to: number | null, now = Date.now()): string {
  if (to === null) return `${dayTime(from, false, now)} to now`;
  const end = startOfDay(from) === startOfDay(to) ? clockTime(to) : dayTime(to, false, now).replace(/^(Today|Yesterday)/, (w) => w.toLowerCase());
  return `${dayTime(from, false, now)} to ${end}`;
}

export function spanText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${s % 3600 >= 60 ? ` ${Math.floor((s % 3600) / 60)}m` : ""}`;
  return `${Math.floor(s / 86400)}d${s % 86400 >= 3600 ? ` ${Math.floor((s % 86400) / 3600)}h` : ""}`;
}

export const humanize = (kind: string | null | undefined) => (kind ? kind.replace(/_/g, " ") : "");

const ICONS = {
  passed: <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />,
  degraded: <path d="M8 2.5l6 11H2z M8 6.5v3.2 M8 11.6v.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />,
  failed: <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />,
  unknown: <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.8" />,
};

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

export function Skeleton({ height = 16, width = "100%", radius = 8 }: { height?: number; width?: number | string; radius?: number }) {
  return <span className="skeleton" style={{ height, width, borderRadius: radius }} aria-hidden="true" />;
}

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function timeUntil(iso: string, now: number): string {
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  if (s <= 0) return "due now";
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  return `in ${Math.round(s / 3600)}h`;
}
