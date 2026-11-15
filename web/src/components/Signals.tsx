/**
 * Quiet signals from an API that aren't failures:
 *  - a Deprecation/Sunset announcement in its response headers;
 *  - value changes: a field that started arriving null or empty.
 * Each renders nothing unless there is something to say.
 */
import { api, type DeprecationNotice, type ValueDrift } from "../api.ts";
import { fmtTime, timeAgo, useData } from "../lib.tsx";

const DAY = 86_400_000;

function daysLeft(n: DeprecationNotice): number | null {
  return n.sunset ? Math.floor((new Date(n.sunset).getTime() - Date.now()) / DAY) : null;
}

const longDate = (iso: string) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "long", year: "numeric" });

/** For lists: "Sunset in 43 days", "Sunset passed" or "Deprecated". */
export function SunsetTag({ notice }: { notice: DeprecationNotice | null | undefined }) {
  if (!notice) return null;
  const days = daysLeft(notice);
  const text = days === null ? "Deprecated" : days < 0 ? "Sunset passed" : days === 0 ? "Sunset today" : `Sunset in ${days} day${days === 1 ? "" : "s"}`;
  const tone = days !== null && days <= 14 ? "pill-critical" : "pill-warning";
  return <span className={`pill ${tone}`} title={describe(notice)}>{text}</span>;
}

/** "It stops working on 1 January 2027, in 48 days." and the like. */
function whenText(n: DeprecationNotice): string {
  const days = daysLeft(n);
  if (days === null) return "No shutdown date was given.";
  if (days < 0) return `Its shutdown date, ${longDate(n.sunset!)}, has passed.`;
  return `It stops working on ${longDate(n.sunset!)}, ${days === 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`}.`;
}

function describe(n: DeprecationNotice): string {
  const head = n.deprecated ? `The API says this endpoint is deprecated${n.since ? ` (since ${longDate(n.since)})` : ""}.` : "The API has scheduled this endpoint for removal.";
  return `${head} ${whenText(n)}`;
}

/** For a monitor's page: what was announced and where to read more. */
export function DeprecationNoticeBox({ notice }: { notice: DeprecationNotice | null | undefined }) {
  if (!notice) return null;
  const days = daysLeft(notice);
  return (
    <div className={`notice${days !== null && days <= 14 ? " urgent" : ""}`} role="note">
      <strong>{notice.deprecated ? "Deprecated endpoint." : "Scheduled for removal."}</strong> {whenText(notice)}
      {notice.link && <> <a href={notice.link} target="_blank" rel="noopener noreferrer">Read the provider's notice</a>.</>}
      <div className="hint" style={{ marginTop: 4 }}>Announced in the API's response headers (Deprecation / Sunset). Checks still pass until it actually changes.</div>
    </div>
  );
}

const KIND_TEXT: Record<ValueDrift["kind"], string> = { became_null: "arrives null", became_empty: "arrives empty" };
const pct = (r: number) => `${Math.round(r * 100)}%`;

/** The monitor's value changes; nothing at all when there are none. */
export function ValueChanges({ monitorId }: { monitorId: number }) {
  const [data] = useData(() => api<{ valueDrifts: ValueDrift[] }>("GET", `/api/monitors/${monitorId}/value-drifts`), [monitorId], 30000);
  const list = data?.valueDrifts ?? [];
  if (list.length === 0) return null;
  return (
    <div className="card">
      <h2>Value changes</h2>
      <p className="small muted" style={{ marginTop: -4 }}>Same shape, different values: fields that started arriving null or empty. Readback counts these; it never stores the values.</p>
      {list.map((v) => (
        <div key={v.id} className={`issue ${v.status === "open" ? "warn" : "info"}`}>
          <span className="mark">{v.status === "open" ? "!" : "✓"}</span>
          <span>
            <code>{v.path}</code> {KIND_TEXT[v.kind]} in {pct(v.afterRate)} of recent responses (before: {pct(v.beforeRate)})
            <div className="small muted" title={fmtTime(v.firstSeenAt)}>
              {v.status === "open" ? `since ${timeAgo(v.firstSeenAt)}` : `back to normal ${timeAgo(v.resolvedAt)}`}
            </div>
          </span>
        </div>
      ))}
    </div>
  );
}
