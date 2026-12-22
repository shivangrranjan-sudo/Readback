import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, type DashboardMonitor, type ObservationGap } from "../api.ts";
import { clockTime, dayName, dayTime, navigate, Skeleton, spanText, startOfDay, timeRange, useData, useNow } from "../lib.tsx";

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
  gaps?: ObservationGap[];
}

const RANGES = [
  { minutes: 60, label: "1h" },
  { minutes: 360, label: "6h" },
  { minutes: 1440, label: "24h" },
] as const;
const MAX_LANES = 10;

const COLOR: Record<TimelineCheck["status"], string> = { passed: "var(--good)", degraded: "var(--warning)", failed: "var(--critical)" };

// callback ref: the element only mounts once data has loaded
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

function midnightsBetween(from: number, to: number): number[] {
  const out: number[] = [];
  for (let m = startOfDay(to); m > from; m = startOfDay(m - 1)) out.unshift(m);
  return out;
}

export function FleetTimeline({ monitors }: { monitors: DashboardMonitor[] }) {
  const [minutes, setMinutes] = useState<number>(60);
  const [showAll, setShowAll] = useState(false);
  const [data] = useData(() => api<TimelineResponse>("GET", `/api/timeline?minutes=${minutes}`), [minutes], 30000);
  const now = useNow(15000);
  const [trackRef, width] = useWidth();
  const [hover, setHover] = useState<{ x: number; monitorId: number; check: TimelineCheck | null } | null>(null);
  const hatchId = `gap-hatch-${useId().replace(/:/g, "")}`;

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

  const axis = (width < 420 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((f) => ({ f, label: f === 1 ? "now" : clockTime(from + span * f) }));
  const midnights = midnightsBetween(from, now);
  const days = midnights.length === 0 ? [] : [
    ...((midnights[0]! - from) / span > 0.12 ? [{ f: 0, label: dayName(from, now) }] : []),
    ...midnights.map((m) => ({ f: (m - from) / span, label: dayName(m, now) })),
  ];
  const gaps = (data?.gaps ?? []).map((g) => {
    const start = Math.max(new Date(g.startedAt).getTime(), from);
    const end = Math.min(g.endedAt ? new Date(g.endedAt).getTime() : now, now);
    return { ...g, start, end, x0: ((start - from) / span) * width, x1: ((end - from) / span) * width };
  }).filter((g) => g.end > g.start);
  const unwatchedSeconds = gaps.reduce((n, g) => n + (g.end - g.start) / 1000, 0);
  const total = data?.checks.length ?? 0;
  const failedTotal = data?.checks.filter((c) => c.status === "failed").length ?? 0;
  const hoverTime = hover ? from + (hover.x / Math.max(width, 1)) * span : 0;
  const hoverLaneIndex = hover ? visible.findIndex((l) => l.m.id === hover.monitorId) : -1;
  const hoverGap = hover && !hover.check ? gaps.find((g) => hoverTime >= g.start && hoverTime <= g.end) : undefined;

  return (
    <section className="card timeline-card" aria-labelledby="timeline-title">
      <div className="timeline-head">
        <h2 id="timeline-title">Every check, last {minutes === 60 ? "hour" : minutes === 360 ? "6 hours" : "24 hours"}</h2>
        <span className="small muted">
          {data ? `${total} check${total === 1 ? "" : "s"}${failedTotal ? `, ${failedTotal} failed` : ""}` : ""}
          {unwatchedSeconds >= 60 && <>, <span className="unwatched">not watching for {spanText(unwatchedSeconds)}</span></>}
        </span>
        <div className="spacer" />
        <div className="timeline-legend" aria-hidden="true">
          <span><i style={{ background: "var(--good)" }} /> passed</span>
          <span><i style={{ background: "var(--warning)" }} /> slow</span>
          <span><i style={{ background: "var(--critical)" }} /> failed</span>
          <span><i style={{ background: "var(--accent)", opacity: 0.6 }} /> maintenance</span>
          {gaps.length > 0 && <span><i className="gap" /> not watching</span>}
        </div>
        <div className="segmented" role="radiogroup" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.minutes} role="radio" aria-checked={minutes === r.minutes} onClick={() => setMinutes(r.minutes)}>{r.label}</button>
          ))}
        </div>
      </div>

      {!data && <div className="stack" style={{ gap: 8 }}>{[0, 1, 2].map((i) => <Skeleton key={i} height={18} />)}</div>}

      {data && lanes.length === 0 && <div className="small muted" style={{ padding: "6px 0 8px" }}>Checks will appear here as they run.</div>}

      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" className="gap-hatch-bg" />
            <line x1="0" y1="0" x2="0" y2="6" className="gap-hatch-line" strokeWidth="2" />
          </pattern>
        </defs>
      </svg>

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
                    {midnights.map((m) => {
                      const mx = Math.round(((m - from) / span) * width) + 0.5;
                      return <line key={`day-${m}`} className="day-line" x1={mx} x2={mx} y1={-4} y2={22} />;
                    })}
                    {gaps.map((g) => (
                      <rect key={`gap-${g.start}`} x={g.x0} y={0} width={Math.max(g.x1 - g.x0, 2)} height={18} fill={`url(#${hatchId})`} />
                    ))}
                    {checks.map((c) => {
                      const cx = x(c.at);
                      if (cx < -tickW || cx > width + tickW) return null;
                      const fill = c.inMaintenance ? "var(--accent)" : COLOR[c.status];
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
              <div className="timeline-cursor" style={{ left: `calc(var(--lane-offset) + ${hover.x}px)` }} />
              <div
                className="timeline-tip"
                style={{ left: `calc(var(--lane-offset) + ${Math.min(Math.max(hover.x, 90), width - 90)}px)`, top: hoverLaneIndex * 26 }}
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
                      <div className="muted">{dayTime(new Date(hover.check.at).getTime(), true, now)}</div>
                    </>
                  ) : hoverGap ? (
                    <>
                      <strong>Not watching</strong>
                      <div>Readback wasn't running{hoverGap.endedAt ? ` for ${spanText(hoverGap.durationSeconds)}` : " (still not running)"}</div>
                      <div className="muted">{timeRange(hoverGap.start, hoverGap.endedAt ? hoverGap.end : null, now)}</div>
                    </>
                  ) : (
                    <span className="muted">{dayTime(hoverTime, false, now)}</span>
                  )}
                </div>
              </div>
            </>
          )}

          <div className="timeline-axis" aria-hidden="true">
            <span />
            <div>
              <div className="axis-labels">
                {axis.map((a) => <span key={a.f} style={{ left: `${a.f * 100}%` }}>{a.label}</span>)}
              </div>
              {days.length > 0 && (
                <div className="axis-days">
                  {days.map((d) => (
                    <span key={d.f} className={d.f === 0 ? "start" : d.f > 0.88 ? "end" : ""} style={{ left: `${d.f * 100}%` }}>{d.label}</span>
                  ))}
                </div>
              )}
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
