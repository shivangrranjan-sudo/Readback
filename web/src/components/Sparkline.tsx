/**
 * A tiny latency trend line for monitor cards. Gaps (checks with no
 * response) break the line instead of being drawn as zero, which would look
 * like a sudden speed-up.
 */
export function Sparkline({ values, height = 30, compact = false }: { values: (number | null)[]; height?: number; compact?: boolean }) {
  const numbers = values.filter((v): v is number => v !== null);
  if (numbers.length < 2) {
    return compact
      ? <div className="sparkline-empty small muted" style={{ height }}>No data yet</div>
      : <div className="sparkline-empty small muted">Latency trend appears after a few checks</div>;
  }
  const max = Math.max(...numbers);
  const min = Math.min(...numbers);
  const span = max - min || 1;
  const W = 100;
  const pad = 3; // keep the stroke inside the box
  const x = (i: number) => (values.length === 1 ? W / 2 : (i / (values.length - 1)) * W);
  const y = (v: number) => pad + (1 - (v - min) / span) * (height - pad * 2);

  // Split into continuous segments at null values.
  const segments: string[] = [];
  let current: string[] = [];
  values.forEach((v, i) => {
    if (v === null) {
      if (current.length > 1) segments.push(current.join(" "));
      current = [];
    } else current.push(`${x(i).toFixed(2)},${y(v).toFixed(2)}`);
  });
  if (current.length > 1) segments.push(current.join(" "));

  const last = numbers[numbers.length - 1]!;
  return (
    <svg
      className="sparkline"
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      height={height}
      role="img"
      aria-label={`Latency over the last ${values.length} checks: from ${min} to ${max} ms, latest ${last} ms`}
    >
      {segments.map((points, i) => (
        <polyline key={i} points={points} fill="none" stroke="var(--series-1)" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}
