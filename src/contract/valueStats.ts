export type ValueStats = Record<string, { n: number; null: number; empty: number }>;

const MAX_PATHS = 300;
const MAX_DEPTH = 8;
const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function computeValueStats(body: unknown): ValueStats | null {
  if (body === undefined) return null;
  const stats: ValueStats = {};
  let paths = 0;
  const bump = (path: string, v: unknown) => {
    let s = stats[path];
    if (!s) {
      if (paths >= MAX_PATHS) return;
      paths++;
      s = stats[path] = { n: 0, null: 0, empty: 0 };
    }
    s.n++;
    if (v === null) s.null++;
    else if (v === "" || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0)) s.empty++;
  };
  const walk = (v: unknown, path: string, depth: number) => {
    bump(path, v);
    if (depth >= MAX_DEPTH || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, `${path}[*]`, depth + 1);
    } else {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (SIMPLE_NAME.test(k)) walk(child, `${path}.${k}`, depth + 1);
      }
    }
  };
  walk(body, "$", 0);
  return stats;
}

export interface ValueDriftFinding {
  path: string;
  kind: "became_null" | "became_empty";
  beforeRate: number;
  afterRate: number;
}

export interface ValueDriftOptions {
  recent: number;
  minBaseline: number;
  rareRate: number;
  mostRate: number;
  recoveredRate: number;
}

export const DEFAULT_VALUE_DRIFT: ValueDriftOptions = { recent: 10, minBaseline: 20, rareRate: 0.05, mostRate: 0.6, recoveredRate: 0.1 };

function sum(list: ValueStats[], path: string) {
  let n = 0, nul = 0, empty = 0;
  for (const s of list) {
    const x = s[path];
    if (!x) continue;
    n += x.n;
    nul += x.null;
    empty += x.empty;
  }
  return { n, null: nul, empty };
}

export function detectValueDrift(
  newestFirst: ValueStats[],
  opts: ValueDriftOptions = DEFAULT_VALUE_DRIFT,
): { findings: ValueDriftFinding[]; recentRate: (path: string, kind: ValueDriftFinding["kind"]) => number | null } {
  const recent = newestFirst.slice(0, opts.recent);
  const before = newestFirst.slice(opts.recent);
  const rateOf = (list: ValueStats[], path: string, kind: ValueDriftFinding["kind"]) => {
    const s = sum(list, path);
    return s.n === 0 ? null : (kind === "became_null" ? s.null : s.empty) / s.n;
  };
  const findings: ValueDriftFinding[] = [];
  if (recent.length >= opts.recent && before.length >= opts.minBaseline) {
    const paths = new Set(recent.flatMap((s) => Object.keys(s)));
    for (const path of [...paths].sort()) {
      const seenRecent = recent.filter((s) => s[path]).length;
      const seenBefore = before.filter((s) => s[path]).length;
      if (seenRecent < opts.recent / 2 || seenBefore < opts.minBaseline / 2) continue;
      for (const kind of ["became_null", "became_empty"] as const) {
        const b = rateOf(before, path, kind);
        const a = rateOf(recent, path, kind);
        if (b !== null && a !== null && b <= opts.rareRate && a >= opts.mostRate) findings.push({ path, kind, beforeRate: b, afterRate: a });
      }
    }
    // Report the outermost change only.
    const kept = findings.filter((f) => !findings.some((g) => g !== f && g.kind === f.kind && (f.path.startsWith(`${g.path}.`) || f.path.startsWith(`${g.path}[`))));
    findings.length = 0;
    findings.push(...kept);
  }
  return { findings, recentRate: (path, kind) => rateOf(recent, path, kind) };
}

export function describeValueDrift(f: { path: string; kind: string; beforeRate: number; afterRate: number }): string {
  const pct = (r: number) => `${Math.round(r * 100)}%`;
  const what = f.kind === "became_null" ? "null" : "empty";
  return `${f.path} is now ${what} in ${pct(f.afterRate)} of responses (was ${pct(f.beforeRate)})`;
}
