import { useEffect, useRef, useState } from "react";
import type { HistoryPoint } from "../api.ts";

/** Measure an element's width so SVGs draw in real pixels (text never scales). */
function useWidth<T extends HTMLElement>(fallback = 720): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(300, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

const fmtBucket = (iso: string, resolution: "hour" | "day") =>
  resolution === "day"
    ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const H = 200;
const M = { top: 12, right: 64, bottom: 24, left: 44 };

/** Stacked bars of check outcomes per bucket (status colors + legend with icons). */
export function OutcomeChart({ points, resolution }: { points: HistoryPoint[]; resolution: "hour" | "day" }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const iw = W - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const maxV = niceMax(Math.max(1, ...points.map((p) => p.passed + p.degraded + p.failed + p.maintenance)));
  const slot = iw / Math.max(points.length, 1);
  const barW = Math.max(2, Math.min(28, slot - 2)); // 2px surface gap between bars
  const y = (v: number) => M.top + ih - (v / maxV) * ih;
  const h = (v: number) => (v / maxV) * ih;
  const hp = hover !== null ? points[hover] : undefined;

  return (
    <div className="chart-wrap" ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Check outcomes per period"
        onMouseLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={M.left} x2={W - M.right} y1={y(f * maxV)} y2={y(f * maxV)} stroke="var(--border)" />
            <text x={M.left - 8} y={y(f * maxV)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--text-muted)">{Math.round(f * maxV)}</text>
          </g>
        ))}
        {points.map((p, i) => {
          const x = M.left + i * slot + (slot - barW) / 2;
          let acc = 0;
          const segs = [
            { v: p.passed, fill: "var(--good)" },
            { v: p.degraded, fill: "var(--warning)" },
            { v: p.failed, fill: "var(--critical)" },
            { v: p.maintenance, fill: "var(--text-muted)" },
          ].filter((s) => s.v > 0);
          return (
            <g key={p.bucketStart} onMouseEnter={() => setHover(i)}>
              {/* full-height hit target, bigger than the mark */}
              <rect x={M.left + i * slot} y={M.top} width={slot} height={ih} fill="transparent" />
              {segs.map((s, k) => {
                const top = acc + s.v;
                const rect = (
                  <rect key={k} x={x} y={y(top)} width={barW} height={Math.max(0, h(s.v) - (k < segs.length - 1 ? 2 : 0))}
                    rx={k === segs.length - 1 ? Math.min(4, barW / 2) : 0} fill={s.fill} opacity={hover === null || hover === i ? 1 : 0.55} />
                );
                acc = top;
                return rect;
              })}
            </g>
          );
        })}
        <text x={M.left} y={H - 6} fontSize={11} fill="var(--text-muted)">{points[0] ? fmtBucket(points[0].bucketStart, resolution) : ""}</text>
        <text x={W - M.right} y={H - 6} fontSize={11} fill="var(--text-muted)" textAnchor="end">
          {points.length ? fmtBucket(points[points.length - 1]!.bucketStart, resolution) : ""}
        </text>
      </svg>
      {hp && hover !== null && (
        <div className="chart-tip" style={{ left: `${((M.left + (hover + 0.5) * slot) / W) * 100}%`, top: 0, transform: hover > points.length / 2 ? "translateX(calc(-100% - 10px))" : "translateX(10px)" }}>
          <div><strong>{fmtBucket(hp.bucketStart, resolution)}</strong></div>
          <div>{hp.uptimePercent !== null ? `${hp.uptimePercent}% up` : "no judged checks"}</div>
          <div className="muted">✓ {hp.passed} passed · ▲ {hp.degraded} degraded · ✕ {hp.failed} failed{hp.maintenance ? ` · ${hp.maintenance} in maintenance` : ""}</div>
        </div>
      )}
      <div className="row small muted chart-legend" style={{ gap: 14, marginTop: 6 }}>
        <span className="row" style={{ gap: 5 }}><svg width="10" height="10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="var(--good)" /></svg>✓ passed</span>
        <span className="row" style={{ gap: 5 }}><svg width="10" height="10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="var(--warning)" /></svg>▲ degraded (slow)</span>
        <span className="row" style={{ gap: 5 }}><svg width="10" height="10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="var(--critical)" /></svg>✕ failed</span>
        <span className="row" style={{ gap: 5 }}><svg width="10" height="10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="var(--text-muted)" /></svg>maintenance</span>
      </div>
    </div>
  );
}

/** p50 and p95 latency lines (two series: legend + direct end labels). */
export function LatencyTrendChart({ points, resolution }: { points: HistoryPoint[]; resolution: "hour" | "day" }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const withData = points.filter((p) => p.latencyP50 !== null);
  if (withData.length === 0) return <div ref={ref} className="muted small">No latency data in this period.</div>;

  const iw = W - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const maxV = niceMax(Math.max(1, ...withData.map((p) => p.latencyP95 ?? p.latencyP50 ?? 0)) * 1.05);
  const x = (i: number) => M.left + (withData.length === 1 ? iw / 2 : (i / (withData.length - 1)) * iw);
  const y = (v: number) => M.top + ih - (v / maxV) * ih;
  const line = (key: "latencyP50" | "latencyP95") =>
    withData.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[key] ?? 0).toFixed(1)}`).join("");
  const last = withData[withData.length - 1]!;
  const fmt = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
  // keep end labels apart
  let y50 = y(last.latencyP50 ?? 0);
  let y95 = y(last.latencyP95 ?? 0);
  if (y50 - y95 < 14) {
    const mid = (y50 + y95) / 2;
    y95 = mid - 7;
    y50 = mid + 7;
  }
  const hp = hover !== null ? withData[hover] : undefined;

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r) return;
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    withData.forEach((_, i) => {
      if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i;
    });
    setHover(best);
  };

  return (
    <div className="chart-wrap" ref={ref}>
      <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Latency percentiles over time"
        onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={M.left} x2={W - M.right} y1={y(f * maxV)} y2={y(f * maxV)} stroke="var(--border)" />
            <text x={M.left - 8} y={y(f * maxV)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--text-muted)">{fmt(f * maxV)}</text>
          </g>
        ))}
        <path d={line("latencyP95")} fill="none" stroke="var(--series-2)" strokeWidth={2} strokeLinejoin="round" />
        <path d={line("latencyP50")} fill="none" stroke="var(--series-1)" strokeWidth={2} strokeLinejoin="round" />
        {/* Point markers keep sparse data (incl. a single period) visible. */}
        {withData.length <= 48 && withData.map((p, i) => (
          <g key={p.bucketStart}>
            <circle cx={x(i)} cy={y(p.latencyP95 ?? 0)} r={4} fill="var(--series-2)" stroke="var(--surface-1)" strokeWidth={2} />
            <circle cx={x(i)} cy={y(p.latencyP50 ?? 0)} r={4} fill="var(--series-1)" stroke="var(--surface-1)" strokeWidth={2} />
          </g>
        ))}
        <text x={W - M.right + 6} y={y95} dy="0.32em" fontSize={11} fill="var(--text-secondary)">p95</text>
        <text x={W - M.right + 6} y={y50} dy="0.32em" fontSize={11} fill="var(--text-secondary)">p50</text>
        {hp && hover !== null && (
          <g pointerEvents="none">
            <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + ih} stroke="var(--border-strong)" />
            <circle cx={x(hover)} cy={y(hp.latencyP95 ?? 0)} r={4.5} fill="var(--series-2)" stroke="var(--surface-1)" strokeWidth={2} />
            <circle cx={x(hover)} cy={y(hp.latencyP50 ?? 0)} r={4.5} fill="var(--series-1)" stroke="var(--surface-1)" strokeWidth={2} />
          </g>
        )}
        <text x={M.left} y={H - 6} fontSize={11} fill="var(--text-muted)">{fmtBucket(withData[0]!.bucketStart, resolution)}</text>
        <text x={W - M.right} y={H - 6} fontSize={11} fill="var(--text-muted)" textAnchor="end">{fmtBucket(last.bucketStart, resolution)}</text>
      </svg>
      {hp && hover !== null && (
        <div className="chart-tip" style={{ left: `${(x(hover) / W) * 100}%`, top: 0, transform: hover > withData.length / 2 ? "translateX(calc(-100% - 10px))" : "translateX(10px)" }}>
          <div><strong>{fmtBucket(hp.bucketStart, resolution)}</strong></div>
          <div>p50 {fmt(hp.latencyP50 ?? 0)} · p95 {fmt(hp.latencyP95 ?? 0)}</div>
          <div className="muted">avg {fmt(hp.latencyAvg ?? 0)} · max {fmt(hp.latencyMax ?? 0)}</div>
        </div>
      )}
      <div className="row small muted chart-legend" style={{ gap: 14, marginTop: 6 }}>
        <span className="row" style={{ gap: 5 }}><svg width="18" height="10" aria-hidden="true"><line x1="0" x2="18" y1="5" y2="5" stroke="var(--series-1)" strokeWidth="2" /></svg>p50 (typical)</span>
        <span className="row" style={{ gap: 5 }}><svg width="18" height="10" aria-hidden="true"><line x1="0" x2="18" y1="5" y2="5" stroke="var(--series-2)" strokeWidth="2" /></svg>p95 (slow tail)</span>
      </div>
    </div>
  );
}
