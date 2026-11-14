/**
 * Small, global toast notifications: `toast("Monitor saved")` from anywhere,
 * rendered by one <Toaster /> in App. A module-level store (no React context)
 * so non-component code can call it too.
 *
 * Toasts enter from the bottom and leave the same way they came (spatial
 * consistency), are announced to screen readers (aria-live) and fall back to
 * a plain fade when the user prefers reduced motion (see styles.css).
 */
import { useEffect, useState } from "react";

export type ToastKind = "success" | "error" | "info";
interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
  leaving: boolean;
}

let items: Toast[] = [];
let nextId = 1;
const listeners = new Set<(t: Toast[]) => void>();
const emit = () => listeners.forEach((fn) => fn(items));

const VISIBLE_MS = 3500;
const EXIT_MS = 220;
const MAX = 4;

function dismiss(id: number) {
  if (!items.some((t) => t.id === id && !t.leaving)) return;
  items = items.map((t) => (t.id === id ? { ...t, leaving: true } : t));
  emit();
  setTimeout(() => {
    items = items.filter((t) => t.id !== id);
    emit();
  }, EXIT_MS);
}

export function toast(message: string, kind: ToastKind = "success"): void {
  const t: Toast = { id: nextId++, message, kind, leaving: false };
  items = [...items, t].slice(-MAX);
  emit();
  // Errors stay a little longer: they usually need reading.
  setTimeout(() => dismiss(t.id), kind === "error" ? VISIBLE_MS * 2 : VISIBLE_MS);
}

const ICON: Record<ToastKind, React.ReactNode> = {
  success: <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />,
  error: <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />,
  info: <path d="M8 7.5v4 M8 4.6v.2" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />,
};

export function Toaster() {
  const [list, setList] = useState<Toast[]>(items);
  useEffect(() => {
    listeners.add(setList);
    return () => {
      listeners.delete(setList);
    };
  }, []);
  return (
    <div className="toaster" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast ${t.kind}${t.leaving ? " leaving" : ""}`}>
          <svg viewBox="0 0 16 16" aria-hidden="true">{ICON[t.kind]}</svg>
          <span>{t.message}</span>
          <button className="toast-close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>×</button>
        </div>
      ))}
    </div>
  );
}
