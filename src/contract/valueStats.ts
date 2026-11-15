/**
 * Value drift: noticing when a field keeps its shape but changes meaning.
 *
 * Schema drift catches a field that disappears or changes type. It can't see
 * a field that is still there with the same type, but now arrives `null`
 * (where it never did), or a list that is now always empty. To the client,
 * that is often just as broken: "no results" for every user.
 *
 * Readback promises never to store response values, so this works from
 * counts only. For every field path of each response we count how often it
 * appeared, how often it was null, and how often it was empty ("", [] or {}).
 * Those counts are stored per check; findings compare the most recent checks
 * with the ones before them. No value ever leaves this module.
 *
 * Pure functions; the service layer stores and compares.
 */

/** Per path: occurrences, nulls, empties. Path syntax as elsewhere, arrays as [*]. */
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
  /** Checks that make up "recently" (default 10). */
  recent: number;
  /** At least this many earlier checks are needed to compare against (default 20). */
  minBaseline: number;
  /** "Rarely" before: at most this share (default 5%). */
  rareRate: number;
  /** "Mostly" now: at least this share (default 60%). */
  mostRate: number;
  /** A finding resolves when the recent share falls to this (default 10%). */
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

/**
 * Compare the newest `recent` checks (index 0 = newest) with the older ones.
 * Returns new findings and the rates per open (path, kind) so the caller can
 * resolve findings that recovered.
 */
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
      // Enough evidence on both sides: the field appeared in most checks of each window.
      const seenRecent = recent.filter((s) => s[path]).length;
      const seenBefore = before.filter((s) => s[path]).length;
      if (seenRecent < opts.recent / 2 || seenBefore < opts.minBaseline / 2) continue;
      for (const kind of ["became_null", "became_empty"] as const) {
        const b = rateOf(before, path, kind);
        const a = rateOf(recent, path, kind);
        if (b !== null && a !== null && b <= opts.rareRate && a >= opts.mostRate) findings.push({ path, kind, beforeRate: b, afterRate: a });
      }
    }
    // Report the outermost change only: if $.items became empty, $.items[*].x vanishing is the same story.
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
