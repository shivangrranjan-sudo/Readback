/**
 * Fleet timeline: every check of every monitor on one shared time axis.
 *
 * Per-monitor views can't show that five APIs failed in the same minute,
 * which usually means a shared dependency (DNS, a gateway, the database)
 * rather than five separate bugs. Here that reads as one vertical red band.
 * Hovering shows a crosshair across all lanes at that moment, plus the
 * nearest check in the lane under the pointer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type DashboardMonitor } from "../api.ts";
import { navigate, Skeleton, useData, useNow } from "../lib.tsx";

interface TimelineCheck {
  monitorId: number;
  id: number;
  status: "passed" | "degraded" | "failed";
  latencyMs: number | null;
  at: string;
  inMaintenance: boolean;
}
interface TimelineResponse {
  minutes: number;
  truncated: boolean;
  checks: TimelineCheck[];
}

const RANGES = [
  { minutes: 60, label: "1h" },
  { minutes: 360, label: "6h" },
  { minutes: 1440, label: "24h" },
] as const;
const MAX_LANES = 10;

const COLOR: Record<TimelineCheck["status"], string> = { passed: "var(--good)", degraded: "var(--warning)", failed: "var(--critical)" };

/**
 * Width of an element, kept current with ResizeObserver (so ticks are drawn in
 * real pixels). A callback ref, because the measured lane only appears once
 * data has loaded: it (re)attaches whenever the element mounts.
 */
function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    observer.current = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)));
    observer.current.observe(el);
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  return [ref, width];
}

const clock = (t: number, withSeconds = false) =>
  new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });

export function FleetTimeline({ monitors }: { monitors: DashboardMonitor[] }) {
  const [minutes, setMinutes] = useState<number>(60);
  const [showAll, setShowAll] = useState(false);
  // Live updates refresh this when a check lands; 30s is only the fallback.
  const [data] = useData(() => api<TimelineResponse>("GET", `/api/timeline?minutes=${minutes}`), [minutes], 30000);
  const now = useNow(15000);
  const [trackRef, width] = useWidth();
  const [hover, setHover] = useState<{ x: number; monitorId: number; check: TimelineCheck | null } | null>(null);

  const from = now - minutes * 60_000;
  const span = now - from;
  const x = (iso: string) => ((new Date(iso).getTime() - from) / span) * width;

  const byMonitor = useMemo(() => {
    const map = new Map<number, TimelineCheck[]>();
    for (const c of data?.checks ?? []) {
      const list = map.get(c.monitorId);
      if (list) list.push(c);
      else map.set(c.monitorId, [c]);
    }
    return map;
  }, [data]);

  // Problems first, then alphabetical; paused monitors with nothing in the window are left out.
  const lanes = useMemo(
    () =>
      monitors
        .filter((m) => m.enabled || byMonitor.has(m.id))
        .map((m) => {
          const checks = byMonitor.get(m.id) ?? [];
          return { m, checks, failed: checks.filter((c) => c.status === "failed").length };
        })
        .sort((a, b) => Number(!!b.m.openIncident) - Number(!!a.m.openIncident) || b.failed - a.failed || a.m.name.localeCompare(b.m.name)),
    [monitors, byMonitor],
  );
  const visible = showAll ? lanes : lanes.slice(0, MAX_LANES);
  const tickW = Math.max(2, Math.min(4, width / 240));

  const onMove = (e: React.PointerEvent<HTMLDivElement>, monitorId: number, checks: TimelineCheck[]) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    // Nearest check within a few pixels, so the tooltip only claims a check you're actually on.
    let best: TimelineCheck | null = null;
    let bestD = 7;
    for (const c of checks) {
      const d = Math.abs(x(c.at) - px);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    setHover({ x: best ? x(best.at) : px, monitorId, check: best });
  };

  const axis = (width < 420 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((f) => ({ f, label: f === 1 ? "now" : clock(from + span * f) }));
  const total = data?.checks.length ?? 0;
  const failedTotal = data?.checks.filter((c) => c.status === "failed").length ?? 0;
  const hoverTime = hover ? from + (hover.x / Math.max(width, 1)) * span : 0;
  const hoverLaneIndex = hover ? visible.findIndex((l) => l.m.id === hover.monitorId) : -1;

  return (
    <section className="card timeline-card" aria-labelledby="timeline-title">
      <div className="timeline-head">
        <h2 id="timeline-title">Every check, last {minutes === 60 ? "hour" : minutes === 360 ? "6 hours" : "24 hours"}</h2>
        <span className="small muted">
          {data ? `${total} check${total === 1 ? "" : "s"}${failedTotal ? `, ${failedTotal} failed` : ""}` : ""}
        </span>
        <div className="spacer" />
        <div className="timeline-legend" aria-hidden="true">
          <span><i style={{ background: "var(--good)" }} /> passed</span>
          <span><i style={{ background: "var(--warning)" }} /> slow</span>
          <span><i style={{ background: "var(--critical)" }} /> failed</span>
          <span><i style={{ background: "var(--accent)", opacity: 0.6 }} /> maintenance</span>
        </div>
        <div className="segmented" role="radiogroup" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.minutes} role="radio" aria-checked={minutes === r.minutes} onClick={() => setMinutes(r.minutes)}>{r.label}</button>
          ))}
        </div>
      </div>

      {!data && <div className="stack" style={{ gap: 8 }}>{[0, 1, 2].map((i) => <Skeleton key={i} height={18} />)}</div>}

      {data && lanes.length === 0 && <div className="small muted" style={{ padding: "6px 0 8px" }}>Checks will appear here as they run.</div>}

      {data && lanes.length > 0 && (
        <div className="lanes" onPointerLeave={() => setHover(null)}>
          {visible.map(({ m, checks, failed }, i) => (
            <div className="lane" key={m.id}>
              <a className="lane-name" href={`#/monitors/${m.id}`} title={m.name}>{m.name}</a>
              <div
                className="lane-track"
                ref={i === 0 ? trackRef : undefined}
                role="img"
                aria-label={`${m.name}: ${checks.length} checks in this period${failed ? `, ${failed} failed` : ", none failed"}`}
                onPointerMove={(e) => onMove(e, m.id, checks)}
                onClick={() => hover?.check && navigate(`/monitors/${m.id}`)}
                style={{ cursor: hover?.check && hover.monitorId === m.id ? "pointer" : "default" }}
              >
                {width > 0 && (
                  <svg className="lane-svg" width={width} height={18} aria-hidden="true">
                    {checks.map((c) => {
                      const cx = x(c.at);
                      if (cx < -tickW || cx > width + tickW) return null;
                      const fill = c.inMaintenance ? "var(--accent)" : COLOR[c.status];
                      // Failures are drawn full height; healthy checks a little shorter, so red reads first.
                      const h = c.status === "passed" && !c.inMaintenance ? 12 : 18;
                      return <rect key={c.id} x={Math.round(cx - tickW / 2)} y={(18 - h) / 2} width={tickW} height={h} rx={1} fill={fill} opacity={c.inMaintenance ? 0.6 : 1} />;
                    })}
                  </svg>
                )}
              </div>
            </div>
          ))}

          {hover && width > 0 && (
            <>
              {/* The crosshair spans every lane: what else was happening at this moment? */}
              <div className="timeline-cursor" style={{ left: `calc(168px + 12px + ${hover.x}px)` }} />
              <div
                className="timeline-tip"
                style={{ left: `calc(168px + 12px + ${Math.min(Math.max(hover.x, 90), width - 90)}px)`, top: hoverLaneIndex * 26 }}
              >
                <div className="tip">
                  {hover.check ? (
                    <>
                      <strong>{visible[hoverLaneIndex]?.m.name}</strong>
                      <div>
                        {hover.check.inMaintenance ? "maintenance, " : ""}
                        {hover.check.status === "degraded" ? "slow" : hover.check.status}
                        {hover.check.latencyMs !== null ? `, ${hover.check.latencyMs} ms` : ""}
                      </div>
                      <div className="muted">{clock(new Date(hover.check.at).getTime(), true)}</div>
                    </>
                  ) : (
                    <span className="muted">{clock(hoverTime)}</span>
                  )}
                </div>
              </div>
            </>
          )}

          <div className="timeline-axis" aria-hidden="true">
            <span />
            <div className="axis-labels">
              {axis.map((a) => <span key={a.f} style={{ left: `${a.f * 100}%` }}>{a.label}</span>)}
            </div>
          </div>
          {lanes.length > MAX_LANES && (
            <button className="link small" style={{ marginTop: 6 }} onClick={() => setShowAll((s) => !s)}>
              {showAll ? "Show fewer" : `Show all ${lanes.length} monitors`}
            </button>
          )}
        </div>
      )}
      {data?.truncated && <div className="hint" style={{ marginTop: 6 }}>Showing the most recent 5,000 checks in this period.</div>}
    </section>
  );
}
