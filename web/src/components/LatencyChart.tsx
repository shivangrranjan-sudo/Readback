import { useEffect, useMemo, useRef, useState } from "react";
import type { CheckStatus } from "../api.ts";

export interface LatencyPoint {
  id: number;
  startedAt: string;
  latencyMs: number;
  status: CheckStatus;
}

interface Props {
  series: LatencyPoint[];
  medianMs: number | null;
  thresholdMs: number | null;
  onSelect?: (checkId: number) => void;
}

const H = 240;
const LABEL_GAP = 14;
const M = { top: 14, right: 92, bottom: 26, left: 48 };

function niceMax(v: number): number {
  if (v <= 0) return 10;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

/**
 * Latency over time: one series line, a dashed median reference and the
 * anomaly threshold, both labelled directly. Failed/degraded checks are marked
 * with status-colored markers (also distinguished by shape). Hover shows a
 * crosshair + tooltip; a table view is available for exact values.
 */
export function LatencyChart({ series, medianMs, thresholdMs, onSelect }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  // Draw in real pixels (viewBox width = rendered width) so text never scales.
  const [W, setW] = useState(760);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => entry && setW(Math.max(320, Math.round(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [showTable]);

  const geom = useMemo(() => {
    const maxV = niceMax(Math.max(1, ...series.map((p) => p.latencyMs), thresholdMs ?? 0, medianMs ?? 0) * 1.05);
    const iw = W - M.left - M.right;
    const ih = H - M.top - M.bottom;
    const x = (i: number) => M.left + (series.length <= 1 ? iw / 2 : (i / (series.length - 1)) * iw);
    const y = (v: number) => M.top + ih - (v / maxV) * ih;
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * maxV);
    // Direct labels for the two reference lines: nudge apart if they would overlap.
    let medianY = medianMs !== null ? y(medianMs) : null;
    let thresholdY = thresholdMs !== null && thresholdMs <= maxV ? y(thresholdMs) : null;
    if (medianY !== null && thresholdY !== null && medianY - thresholdY < LABEL_GAP) {
      const mid = (medianY + thresholdY) / 2;
      thresholdY = mid - LABEL_GAP / 2;
      medianY = mid + LABEL_GAP / 2;
    }
    return { maxV, x, y, ticks, ih, labelY: { median: medianY, threshold: thresholdY } };
  }, [series, medianMs, thresholdMs, W]);

  if (series.length === 0) return <div className="empty-state">No latency data yet — run a check.</div>;

  const path = series.map((p, i) => `${i === 0 ? "M" : "L"}${geom.x(i).toFixed(1)},${geom.y(p.latencyMs).toFixed(1)}`).join("");

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestD = Infinity;
    series.forEach((_, i) => {
      const d = Math.abs(geom.x(i) - px);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best);
  };

  const hp = hover !== null ? series[hover] : null;
  const fmt = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
  const label = (v: number) => (v >= 1000 ? `${v / 1000}s` : `${v}ms`);

  return (
    <div>
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
        <span className="small muted">Last {series.length} checks · response time</span>
        <button className="link small" onClick={() => setShowTable((v) => !v)}>
          {showTable ? "Show chart" : "Show table"}
        </button>
      </div>
      {showTable ? (
        <div className="table-wrap" style={{ maxHeight: 260, overflowY: "auto" }}>
          <table>
            <thead>
              <tr><th>Check</th><th>Time</th><th>Latency</th><th>Status</th></tr>
            </thead>
            <tbody>
              {[...series].reverse().map((p) => (
                <tr key={p.id}>
                  <td>#{p.id}</td>
                  <td>{new Date(p.startedAt).toLocaleString()}</td>
                  <td>{fmt(p.latencyMs)}</td>
                  <td>{p.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart-wrap" ref={wrapRef}>
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            width={W}
            height={H}
            role="img"
            aria-label={`Latency over the last ${series.length} checks`}
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            onClick={() => hp && onSelect?.(hp.id)}
            style={{ cursor: onSelect ? "pointer" : undefined }}
          >
            {geom.ticks.map((t) => (
              <g key={t}>
                <line x1={M.left} x2={W - M.right} y1={geom.y(t)} y2={geom.y(t)} stroke="var(--border)" strokeWidth={1} />
                <text x={M.left - 8} y={geom.y(t)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--text-muted)">
                  {label(Math.round(t))}
                </text>
              </g>
            ))}

            {thresholdMs !== null && thresholdMs <= geom.maxV && (
              <g>
                <line x1={M.left} x2={W - M.right} y1={geom.y(thresholdMs)} y2={geom.y(thresholdMs)} stroke="var(--warning)" strokeWidth={1.5} strokeDasharray="2 3" />
                <text x={W - M.right + 6} y={geom.labelY.threshold ?? 0} dy="0.32em" fontSize={11} fill="var(--text-secondary)">
                  anomaly {fmt(thresholdMs)}
                </text>
              </g>
            )}
            {medianMs !== null && (
              <g>
                <line x1={M.left} x2={W - M.right} y1={geom.y(medianMs)} y2={geom.y(medianMs)} stroke="var(--text-muted)" strokeWidth={1} strokeDasharray="5 4" />
                <text x={W - M.right + 6} y={geom.labelY.median ?? 0} dy="0.32em" fontSize={11} fill="var(--text-secondary)">
                  median {fmt(medianMs)}
                </text>
              </g>
            )}

            <path d={path} fill="none" stroke="var(--series-1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

            {series.map((p, i) =>
              p.status === "passed" ? null : p.status === "failed" ? (
                <rect key={p.id} x={geom.x(i) - 4.5} y={geom.y(p.latencyMs) - 4.5} width={9} height={9} rx={1.5}
                  fill="var(--critical)" stroke="var(--surface-1)" strokeWidth={2} />
              ) : (
                <path key={p.id} d={`M${geom.x(i)},${geom.y(p.latencyMs) - 6}l5.5,10h-11z`}
                  fill="var(--warning)" stroke="var(--surface-1)" strokeWidth={2} strokeLinejoin="round" />
              ),
            )}

            {hp && hover !== null && (
              <g pointerEvents="none">
                <line x1={geom.x(hover)} x2={geom.x(hover)} y1={M.top} y2={M.top + geom.ih} stroke="var(--border-strong)" strokeWidth={1} />
                <circle cx={geom.x(hover)} cy={geom.y(hp.latencyMs)} r={4.5} fill="var(--series-1)" stroke="var(--surface-1)" strokeWidth={2} />
              </g>
            )}
            <text x={M.left} y={H - 6} fontSize={11} fill="var(--text-muted)">{new Date(series[0]!.startedAt).toLocaleString()}</text>
            <text x={W - M.right} y={H - 6} fontSize={11} fill="var(--text-muted)" textAnchor="end">
              {new Date(series[series.length - 1]!.startedAt).toLocaleString()}
            </text>
          </svg>
          {hp && hover !== null && (
            <div
              className="chart-tip"
              style={{
                left: `${(geom.x(hover) / W) * 100}%`,
                top: 0,
                transform: geom.x(hover) > W * 0.6 ? "translateX(calc(-100% - 10px))" : "translateX(10px)",
              }}
            >
              <div><strong>{fmt(hp.latencyMs)}</strong> · check #{hp.id}</div>
              <div className="muted">{new Date(hp.startedAt).toLocaleString()} · {hp.status}</div>
            </div>
          )}
          <div className="row small muted chart-legend" style={{ marginTop: 6, gap: 14 }}>
            <span className="row" style={{ gap: 5 }}>
              <svg width="18" height="10" aria-hidden="true"><line x1="0" x2="18" y1="5" y2="5" stroke="var(--series-1)" strokeWidth="2" /></svg>latency
            </span>
            <span className="row" style={{ gap: 5 }}>
              <svg width="10" height="10" aria-hidden="true"><rect width="10" height="10" rx="1.5" fill="var(--critical)" /></svg>failed check
            </span>
            <span className="row" style={{ gap: 5 }}>
              <svg width="12" height="10" aria-hidden="true"><path d="M6,0l6,10h-12z" fill="var(--warning)" /></svg>latency anomaly
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
