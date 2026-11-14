import { useState } from "react";
import { api } from "../api.ts";
import { useData } from "../lib.tsx";

const DISMISS_KEY = "readback.getStartedDismissed";

function readDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * A short setup checklist that replaces empty space on a new installation.
 * Each step ticks itself off from real data; the card disappears once every
 * step is done, or when the user dismisses it.
 */
export function GetStarted({ monitorCount, anyChecked }: { monitorCount: number; anyChecked: boolean }) {
  const [dismissed, setDismissed] = useState(readDismissed);
  const [specs] = useData(() => api<{ specs: unknown[] }>("GET", "/api/specs"), []);
  const [channels] = useData(() => api<{ channels: unknown[] }>("GET", "/api/notification-channels"), []);

  if (dismissed || !specs || !channels) return null;
  const steps = [
    { done: monitorCount > 0, label: "Create your first monitor", hint: "Point it at an API endpoint you care about.", href: "#/monitors/new" },
    { done: anyChecked, label: "Run a check", hint: "Open a monitor and press Check now, or wait for the scheduler.", href: null },
    { done: specs.specs.length > 0, label: "Upload an OpenAPI spec", hint: "Validate responses against the official contract.", href: "#/specs" },
    { done: channels.channels.length > 0, label: "Add an alert channel", hint: "Slack, Discord or any webhook.", href: "#/notifications" },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  if (doneCount === steps.length) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* storage unavailable: hide for this visit only */
    }
    setDismissed(true);
  };

  return (
    <section className="card get-started" aria-labelledby="get-started-title">
      <div className="card-title-row">
        <h2 id="get-started-title">Get started</h2>
        <span className="small muted">{doneCount} of {steps.length} done</span>
      </div>
      <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={doneCount}>
        <span style={{ width: `${(doneCount / steps.length) * 100}%` }} />
      </div>
      <ol className="checklist">
        {steps.map((s) => {
          const content = (
            <>
              <span className={`check-mark ${s.done ? "done" : ""}`} aria-hidden="true">
                {s.done && <svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
              </span>
              <span>
                <span className={s.done ? "done-label" : ""}>{s.label}</span>
                {!s.done && <span className="small muted block">{s.hint}</span>}
              </span>
            </>
          );
          return (
            <li key={s.label}>
              {s.href && !s.done ? <a className="checklist-item" href={s.href}>{content}</a> : <div className="checklist-item">{content}</div>}
            </li>
          );
        })}
      </ol>
      <button className="link small" onClick={dismiss}>Hide this checklist</button>
    </section>
  );
}
