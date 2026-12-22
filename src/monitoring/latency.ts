export interface LatencyBaseline {
  sampleCount: number;
  median: number;
  mad: number;
  p95: number;
}

export interface LatencyConfig {
  minSamples: number;
  zThreshold: number;
  minAbsoluteMs: number;
  minRatio: number;
}

export const DEFAULT_LATENCY_CONFIG: LatencyConfig = {
  minSamples: 20,
  zThreshold: 3.5,
  minAbsoluteMs: 100,
  minRatio: 1.5,
};

export interface LatencyVerdict {
  anomalous: boolean;
  latencyMs: number;
  baseline: LatencyBaseline | null;
  robustZ: number | null;
  thresholdMs: number | null;
  reason: string;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function computeBaseline(samples: readonly number[]): LatencyBaseline | null {
  const clean = samples.filter((x) => Number.isFinite(x) && x >= 0);
  if (clean.length === 0) return null;
  const sorted = [...clean].sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  const deviations = sorted.map((x) => Math.abs(x - median)).sort((a, b) => a - b);
  return {
    sampleCount: sorted.length,
    median,
    mad: quantile(deviations, 0.5),
    p95: quantile(sorted, 0.95),
  };
}

export function evaluateLatency(
  latencyMs: number,
  baseline: LatencyBaseline | null,
  config: LatencyConfig = DEFAULT_LATENCY_CONFIG,
): LatencyVerdict {
  if (!baseline || baseline.sampleCount < config.minSamples) {
    return {
      anomalous: false,
      latencyMs,
      baseline,
      robustZ: null,
      thresholdMs: null,
      reason: `insufficient history (${baseline?.sampleCount ?? 0}/${config.minSamples} samples)`,
    };
  }
  // Floor at 1ms so a flat history doesn't divide by zero.
  const sigma = Math.max(1.4826 * baseline.mad, 1);
  const robustZ = (latencyMs - baseline.median) / sigma;
  const thresholdMs = Math.max(
    baseline.median + config.zThreshold * sigma,
    baseline.median + config.minAbsoluteMs,
    baseline.median * config.minRatio,
  );
  const anomalous = latencyMs > thresholdMs;
  const r = (n: number) => Math.round(n * 10) / 10;
  return {
    anomalous,
    latencyMs,
    baseline,
    robustZ: r(robustZ),
    thresholdMs: Math.round(thresholdMs),
    reason: anomalous
      ? `latency ${latencyMs}ms exceeds threshold ${Math.round(thresholdMs)}ms (median ${r(baseline.median)}ms, robust z ${r(robustZ)})`
      : `within normal range (threshold ${Math.round(thresholdMs)}ms)`,
  };
}
