/**
 * Observation coverage: was Readback actually watching?
 *
 * A monitor that shows "100% uptime" over a day it was only checked for six
 * hours is misleading: uptime is computed from the checks that ran, and a
 * laptop that was asleep or off produces no checks at all, so nothing looks
 * wrong. This module makes those blind spots explicit.
 *
 * How: every worker refreshes one shared heartbeat row every few seconds
 * (recordHeartbeat). If a worker finds the previous heartbeat older than
 * GAP_THRESHOLD_SECONDS, nobody was running in between, and that period is
 * stored as an observation gap. Everything else (coverage percentages,
 * missed-check estimates, the "not running right now" warning) is computed
 * from the gaps when it's read.
 *
 * Times come from the database clock (now()), so several workers on
 * different machines agree on what "late" means.
 */
import type { Database, Queryable } from "../db/database.ts";

/** How often a running worker refreshes the heartbeat. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Silence longer than this counts as a gap (a short restart doesn't). */
export const GAP_THRESHOLD_SECONDS = 120;

export interface ObservationGap {
  /** Null for an ongoing gap (no worker running right now). */
  id: number | null;
  startedAt: Date;
  /** Null while the gap is still going on. */
  endedAt: Date | null;
  source: "heartbeat" | "check_history";
  durationSeconds: number;
}

export interface ObserverStatus {
  /** A worker refreshed the heartbeat within the gap threshold. */
  running: boolean;
  /** When the current unbroken stretch of watching began. */
  watchingSince: Date;
  lastSeenAt: Date;
}

interface GapRow {
  id: number;
  started_at: Date;
  ended_at: Date;
  source: ObservationGap["source"];
}

const seconds = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));

/**
 * Called by each worker on its loop. Returns the gap it recorded, if the
 * previous heartbeat was too old (the first heartbeat ever records nothing).
 */
export async function recordHeartbeat(db: Database, thresholdSeconds = GAP_THRESHOLD_SECONDS): Promise<ObservationGap | null> {
  return db.transaction(async (tx) => {
    await tx.query("INSERT INTO observer_heartbeat (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    // Row lock: with several workers, exactly one of them sees the stale
    // heartbeat and records the gap; the others then see a fresh one.
    const r = await tx.query<{ last_seen_at: Date; silent: boolean }>(
      `SELECT last_seen_at, now() - last_seen_at > make_interval(secs => $1) AS silent
         FROM observer_heartbeat WHERE id = 1 FOR UPDATE`,
      [thresholdSeconds],
    );
    let gap: ObservationGap | null = null;
    if (r.rows[0]?.silent) {
      const g = await tx.query<GapRow>(
        "INSERT INTO observation_gaps (started_at, ended_at) VALUES ($1, now()) RETURNING id, started_at, ended_at, source",
        [r.rows[0].last_seen_at],
      );
      gap = toGap(g.rows[0]!);
      await tx.query("UPDATE observer_heartbeat SET started_at = now() WHERE id = 1");
    }
    await tx.query("UPDATE observer_heartbeat SET last_seen_at = GREATEST(last_seen_at, now()) WHERE id = 1");
    return gap;
  });
}

const toGap = (r: GapRow): ObservationGap => ({
  id: r.id,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  source: r.source,
  durationSeconds: seconds(r.started_at, r.ended_at),
});

export async function observerStatus(db: Queryable, thresholdSeconds = GAP_THRESHOLD_SECONDS): Promise<ObserverStatus | null> {
  const r = await db.query<{ started_at: Date; last_seen_at: Date; running: boolean }>(
    `SELECT started_at, last_seen_at, now() - last_seen_at <= make_interval(secs => $1) AS running
       FROM observer_heartbeat WHERE id = 1`,
    [thresholdSeconds],
  );
  const row = r.rows[0];
  return row ? { running: row.running, watchingSince: row.started_at, lastSeenAt: row.last_seen_at } : null;
}

/**
 * Gaps overlapping [from, to], oldest first, including an ongoing one when
 * no worker is running right now.
 */
export async function gapsBetween(db: Queryable, from: Date, to: Date): Promise<ObservationGap[]> {
  const r = await db.query<GapRow>(
    `SELECT id, started_at, ended_at, source FROM observation_gaps
      WHERE ended_at > $1 AND started_at < $2 ORDER BY started_at LIMIT 500`,
    [from, to],
  );
  const gaps = r.rows.map(toGap);
  const observer = await observerStatus(db);
  if (observer && !observer.running && observer.lastSeenAt < to) {
    gaps.push({ id: null, startedAt: observer.lastSeenAt, endedAt: null, source: "heartbeat", durationSeconds: seconds(observer.lastSeenAt, to) });
  }
  return gaps;
}

/** Seconds of [from, to] covered by gaps (gaps never overlap each other). */
export function blindSeconds(gaps: ObservationGap[], from: Date, to: Date): number {
  let total = 0;
  for (const g of gaps) {
    const start = Math.max(g.startedAt.getTime(), from.getTime());
    const end = Math.min((g.endedAt ?? to).getTime(), to.getTime());
    if (end > start) total += (end - start) / 1000;
  }
  return Math.round(total);
}

export interface WindowCoverage {
  /** Share of the window Readback was watching, 0-100 (null for an empty window). */
  coveragePct: number | null;
  blindSeconds: number;
  /** Roughly how many scheduled checks didn't happen because nobody was running. */
  missedChecks: number;
}

/**
 * Coverage of one monitor over [from, to]. The window starts no earlier than
 * the monitor's creation: a monitor created an hour ago wasn't "missed" for
 * the 23 hours before it existed.
 */
export function monitorCoverage(
  gaps: ObservationGap[],
  monitor: { createdAt: Date; intervalSeconds: number; enabled: boolean },
  from: Date,
  to: Date,
): WindowCoverage {
  const start = new Date(Math.max(from.getTime(), new Date(monitor.createdAt).getTime()));
  const span = (to.getTime() - start.getTime()) / 1000;
  if (span <= 0) return { coveragePct: null, blindSeconds: 0, missedChecks: 0 };
  const blind = blindSeconds(gaps, start, to);
  return {
    coveragePct: Math.round(10_000 * (1 - blind / span)) / 100,
    blindSeconds: blind,
    missedChecks: monitor.enabled ? Math.floor(blind / monitor.intervalSeconds) : 0,
  };
}

/** Everything the dashboard needs about coverage for the last `hours`. */
export async function coverageReport(db: Queryable, hours = 24) {
  const window = Math.min(Math.max(Math.trunc(hours), 1), 24 * 90);
  const now = (await db.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now;
  const from = new Date(now.getTime() - window * 3_600_000);
  const gaps = await gapsBetween(db, from, now);
  const monitors = await db.query<{ id: number; name: string; enabled: boolean; intervalSeconds: number; createdAt: Date }>(
    `SELECT id, name, enabled, interval_seconds AS "intervalSeconds", created_at AS "createdAt" FROM monitors ORDER BY id`,
  );
  const perMonitor = monitors.rows.map((m) => ({ monitorId: m.id, name: m.name, ...monitorCoverage(gaps, m, from, now) }));
  const firstMonitor = monitors.rows.reduce<Date | null>((min, m) => (!min || m.createdAt < min ? m.createdAt : min), null);
  const overall = monitorCoverage(gaps, { createdAt: firstMonitor ?? now, intervalSeconds: 1, enabled: false }, from, now);
  // Per gap, the checks it cost across monitors (for the "while you were away" notice).
  const gapsWithMissed = gaps.map((g) => ({
    ...g,
    missedChecks: monitors.rows.reduce((n, m) => n + monitorCoverage([g], m, g.startedAt, g.endedAt ?? now).missedChecks, 0),
  }));
  return {
    hours: window,
    from,
    to: now,
    observer: await observerStatus(db),
    coveragePct: overall.coveragePct,
    blindSeconds: overall.blindSeconds,
    missedChecks: perMonitor.reduce((n, m) => n + m.missedChecks, 0),
    gaps: gapsWithMissed,
    monitors: perMonitor,
  };
}
