/**
 * Orchestrates a complete check for a monitor:
 *
 *   1. take the monitor's execution lease (prevents overlapping runs)
 *   2. load what the check needs: credentials, OpenAPI validator, schema
 *      baseline, latency history
 *   3. run the check (network I/O happens OUTSIDE any DB transaction, so a
 *      slow endpoint never holds row locks or a pooled connection)
 *   4. in ONE transaction: store the check, update the schema baseline / drift
 *      records, apply incident transitions (+ outbox notifications), update
 *      counters and release the lease
 */
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/database.ts";
import { getCurrentBaseline, learnFromObservation, recordDrift } from "../drift/baselineService.ts";
import { applyCheckToIncidents, type TransitionResult } from "../incidents/incidentService.ts";
import { conflict, notFound } from "../lib/errors.ts";
import { decryptAuthHeaders, decryptSetupStep, getMonitor, type Monitor } from "../monitors/monitorService.ts";
import { loadValidator } from "../specs/specService.ts";
import { activeWindow } from "../maintenance/windows.ts";
import { metrics } from "../lib/metrics.ts";
import { runCheck, type CheckOutcome } from "./checkRunner.ts";
import { computeBaseline } from "./latency.ts";
import { diagnose, needsProbe, RESUME_WARMUP_SECONDS, slowestPhase, typicalTimings, type Diagnosis, type TypicalTimings } from "./diagnosis.ts";
import type { PhaseTimings } from "./httpClient.ts";
import { deprecationFingerprint } from "../contract/deprecation.ts";
import { detectValueDrift, DEFAULT_VALUE_DRIFT, type ValueStats } from "../contract/valueStats.ts";

export type CheckTrigger = "manual" | "scheduled";

const LATENCY_WINDOW = 100;
/** Recent healthy checks used for "how long does each phase usually take". */
const TIMINGS_WINDOW = 20;

/**
 * How long a check may hold its monitor, as SQL over a monitors row. It must
 * cover the worst case or a second worker could start the same check:
 *   every attempt (max_retries + 1), plus the setup/login request (one more
 *   timeout), plus the backoff sleeps between attempts (at most 4s each),
 *   plus slack for database work. A crashed worker's lease simply expires.
 * `alias` is the table alias including the dot, e.g. "m.".
 */
export const leaseSecondsSql = (alias = "") =>
  `(${alias}timeout_ms * (${alias}max_retries + 2)) / 1000.0 + ${alias}max_retries * 4 + 60`;

/**
 * Lease for a manual check. A manual check also counts as the monitor's
 * scheduled run: next_run_at moves one interval ahead, so "Check now" isn't
 * immediately followed by a redundant scheduled check of the same endpoint.
 */
export async function acquireLease(db: Queryable, monitorId: number): Promise<boolean> {
  const r = await db.query(
    `UPDATE monitors SET lease_expires_at = now() + make_interval(secs => ${leaseSecondsSql()}),
            next_run_at = now() + make_interval(secs => interval_seconds)
      WHERE id = $1 AND (lease_expires_at IS NULL OR lease_expires_at < now())`,
    [monitorId],
  );
  return r.rowCount > 0;
}

export async function releaseLease(db: Queryable, monitorId: number): Promise<void> {
  await db.query("UPDATE monitors SET lease_expires_at = NULL WHERE id = $1", [monitorId]);
}

export async function latencySamples(db: Queryable, monitor: Pick<Monitor, "id" | "latencyBaselineSince">): Promise<number[]> {
  // Only fully healthy checks feed the baseline; anomalous (degraded) ones are
  // excluded so a sustained regression doesn't quietly become the new normal.
  const r = await db.query<{ latency_ms: number }>(
    `SELECT latency_ms FROM checks
      WHERE monitor_id = $1 AND status = 'passed' AND NOT in_maintenance
        AND latency_ms IS NOT NULL AND started_at >= $2
      ORDER BY started_at DESC LIMIT $3`,
    [monitor.id, monitor.latencyBaselineSince, LATENCY_WINDOW],
  );
  return r.rows.map((x) => x.latency_ms);
}

export interface CheckExecution {
  checkId: number;
  outcome: CheckOutcome;
  transition: TransitionResult;
  /** Set when the check ran inside a maintenance window (no incident evaluation). */
  maintenanceWindowId: number | null;
}

/**
 * Run a check now. For manual triggers the lease is acquired here (409 if a
 * check is already running); scheduled triggers arrive with the lease already
 * held by the scheduler's claim query.
 */
export async function executeMonitorCheck(
  ctx: AppContext,
  monitorId: number,
  trigger: CheckTrigger,
): Promise<CheckExecution> {
  if (trigger === "manual") {
    if (!(await acquireLease(ctx.db, monitorId))) {
      await getMonitor(ctx.db, monitorId); // 404 if missing
      throw conflict("A check for this monitor is already running");
    }
  }

  let released = false;
  const started = performance.now();
  try {
    const monitor = await getMonitor(ctx.db, monitorId);
    const outcome = await performCheck(ctx, monitor);
    const result = await persistOutcome(ctx, monitor, outcome, trigger);
    released = true;
    metrics.checksTotal.inc({ status: outcome.status, failure_kind: outcome.failureKind ?? "none", trigger });
    metrics.checkDuration.observe((performance.now() - started) / 1000, { trigger });
    return result;
  } finally {
    if (!released) await releaseLease(ctx.db, monitorId).catch(() => {});
  }
}

async function performCheck(ctx: AppContext, monitor: Monitor): Promise<CheckOutcome> {
  let authHeaders: Record<string, string>;
  let setupStep = null;
  let validator = null;
  try {
    authHeaders = decryptAuthHeaders(ctx, monitor);
    setupStep = decryptSetupStep(ctx, monitor);
    if (monitor.openapi) validator = await loadValidator(ctx.db, monitor.openapi);
  } catch (err) {
    const now = new Date();
    ctx.logger.error("check configuration error", { monitorId: monitor.id, error: err });
    return {
      ...emptyOutcome(now),
      failureKind: "configuration_error",
      errorMessage: (err as Error).message.slice(0, 500),
    };
  }

  const baseline = monitor.driftDetection ? await getCurrentBaseline(ctx.db, monitor.id) : null;
  const samples = await latencySamples(ctx.db, monitor);

  const outcome = await runCheck(
    {
      url: monitor.url,
      method: monitor.method,
      headers: monitor.headers,
      requestBody: monitor.requestBody,
      timeoutMs: monitor.timeoutMs,
      followRedirects: monitor.followRedirects,
      maxRetries: monitor.maxRetries,
      expectedStatusCodes: monitor.expectedStatusCodes,
      assertions: monitor.assertions,
      driftDetection: monitor.driftDetection,
      schemaIgnorePaths: monitor.schemaIgnorePaths,
      consumedPaths: monitor.consumedPaths,
    },
    {
      policy: ctx.policy,
      maxResponseBytes: ctx.maxResponseBytes,
      authHeaders,
      setupStep,
      validator,
      activeBaseline: baseline?.status === "active" ? baseline.schema : null,
      latencyBaseline: computeBaseline(samples),
      request: ctx.httpRequest,
    },
  );
  outcome.diagnosis = await diagnoseOutcome(ctx, monitor, outcome);
  return outcome;
}

/**
 * The "is it me or them?" verdict for a bad check. Runs outside any
 * transaction (the reference-site check is network I/O) and can never fail
 * the check itself: if diagnosing goes wrong, the check is stored without one.
 */
export async function diagnoseOutcome(
  ctx: AppContext,
  monitor: Pick<Monitor, "id" | "url">,
  outcome: CheckOutcome,
): Promise<Diagnosis | null> {
  if (outcome.status === "passed") return null;
  try {
    const probe = ctx.connectivity && needsProbe(outcome) ? await ctx.connectivity() : null;
    const typical = outcome.status === "degraded" ? typicalTimings(await recentTimings(ctx.db, monitor.id)) : null;
    const resumed = outcome.status === "degraded" ? await recentResume(ctx.db, outcome.startedAt) : null;
    const probeTypicalMs = probe ? await typicalReferenceMs(ctx.db) : null;
    const recurrences = outcome.status === "degraded" && typical ? await slowStepRecurrences(ctx.db, monitor.id, outcome, typical) : 0;
    return diagnose({
      status: outcome.status,
      failureKind: outcome.failureKind,
      httpStatus: outcome.httpStatus,
      errorMessage: outcome.errorMessage,
      timings: outcome.timings,
      host: new URL(monitor.url).host,
      probe,
      typical,
      resumed,
      probeTypicalMs,
      recurrences,
    });
  } catch (err) {
    ctx.logger.warn("could not diagnose check", { monitorId: monitor.id, error: err });
    return null;
  }
}

/**
 * If Readback resumed watching after a gap shortly before `at`, how long ago
 * and how long the gap was (null otherwise). See diagnosis.ts.
 */
async function recentResume(db: Queryable, at: Date): Promise<{ secondsAgo: number; gapSeconds: number | null } | null> {
  const r = await db.query<{ ended_at: Date; gap_seconds: number }>(
    `SELECT ended_at, extract(epoch FROM ended_at - started_at)::float AS gap_seconds
       FROM observation_gaps WHERE ended_at <= $1 ORDER BY ended_at DESC LIMIT 1`,
    [at],
  );
  const g = r.rows[0];
  if (!g) return null;
  const secondsAgo = (at.getTime() - new Date(g.ended_at).getTime()) / 1000;
  return secondsAgo <= RESUME_WARMUP_SECONDS ? { secondsAgo, gapSeconds: g.gap_seconds } : null;
}

/**
 * Median answer time of the fastest reference site over recent reference
 * checks (needs 5). Each reference check counts once: when several monitors
 * fail together they share one (same checkedAt), and counting it per monitor
 * would let one bad moment outvote everything else.
 */
async function typicalReferenceMs(db: Queryable): Promise<number | null> {
  const r = await db.query<{ fastest: number }>(
    `SELECT fastest FROM (
       SELECT DISTINCT ON (c.diagnosis->'probe'->>'checkedAt') c.id,
              (SELECT min((t->>'latencyMs')::int) FROM jsonb_array_elements(c.diagnosis->'probe'->'targets') t
                WHERE (t->>'reachable')::boolean) AS fastest
         FROM checks c
        WHERE jsonb_typeof(c.diagnosis->'probe') = 'object'
        ORDER BY c.diagnosis->'probe'->>'checkedAt', c.id) p
      ORDER BY id DESC LIMIT 50`,
  );
  const values = r.rows.map((x) => x.fastest).filter((v): v is number => typeof v === "number").sort((a, b) => a - b);
  if (values.length < 5) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** Earlier slow checks of this monitor in the last 7 days whose slowest step was the same as this one's. */
async function slowStepRecurrences(db: Queryable, monitorId: number, outcome: CheckOutcome, typical: TypicalTimings): Promise<number> {
  const phase = slowestPhase(outcome.timings, typical)?.phase;
  if (!phase) return 0;
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM checks
      WHERE monitor_id = $1 AND status = 'degraded' AND started_at >= now() - interval '7 days'
        AND diagnosis->'slowestPhase'->>'phase' = $2`,
    [monitorId, phase],
  );
  return r.rows[0]?.n ?? 0;
}

async function recentTimings(db: Queryable, monitorId: number): Promise<PhaseTimings[]> {
  const r = await db.query<{ timings: PhaseTimings }>(
    `SELECT timings FROM checks
      WHERE monitor_id = $1 AND status = 'passed' AND NOT in_maintenance AND timings IS NOT NULL
      ORDER BY id DESC LIMIT ${TIMINGS_WINDOW}`,
    [monitorId],
  );
  return r.rows.map((x) => x.timings);
}

function emptyOutcome(now: Date): CheckOutcome {
  return {
    status: "failed",
    failureKind: null,
    errorMessage: null,
    httpStatus: null,
    latencyMs: null,
    ttfbMs: null,
    contentType: null,
    responseBytes: null,
    finalUrl: null,
    attempts: 0,
    assertionResults: [],
    contractIssues: [],
    schemaChanges: [],
    observedSchema: null,
    latency: null,
    timings: null,
    diagnosis: null,
    deprecation: null,
    valueStats: null,
    startedAt: now,
    finishedAt: now,
  };
}

async function persistOutcome(
  ctx: AppContext,
  monitorAtStart: Monitor,
  outcome: CheckOutcome,
  trigger: CheckTrigger,
): Promise<CheckExecution> {
  return ctx.db.transaction(async (tx) => {
    // Row lock: serialises with any other writer touching this monitor's
    // counters, baseline or incidents. Re-read so counters are current.
    let monitor: Monitor;
    try {
      monitor = await getMonitor(tx, monitorAtStart.id, { forUpdate: true });
    } catch {
      throw notFound("Monitor"); // deleted mid-check
    }

    const baseline = monitor.driftDetection ? await getCurrentBaseline(tx, monitor.id) : null;
    const maintenance = await activeWindow(tx, monitor.id);

    const inserted = await tx.query<{ id: number }>(
      `INSERT INTO checks (monitor_id, trigger, status, failure_kind, error_message, http_status, latency_ms, ttfb_ms,
         content_type, response_bytes, final_url, attempts, assertion_results, contract_issues, schema_changes,
         observed_schema, latency, baseline_id, started_at, finished_at, in_maintenance, timings, diagnosis, value_stats)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb,$18,$19,$20,$21,
               $22::jsonb,$23::jsonb,$24::jsonb)
       RETURNING id`,
      [
        monitor.id, trigger, outcome.status, outcome.failureKind, outcome.errorMessage, outcome.httpStatus,
        outcome.latencyMs, outcome.ttfbMs, outcome.contentType, outcome.responseBytes, outcome.finalUrl,
        outcome.attempts, JSON.stringify(outcome.assertionResults), JSON.stringify(outcome.contractIssues),
        JSON.stringify(outcome.schemaChanges), outcome.observedSchema ? JSON.stringify(outcome.observedSchema) : null,
        outcome.latency ? JSON.stringify(outcome.latency) : null, baseline?.id ?? null,
        outcome.startedAt, outcome.finishedAt, maintenance !== null,
        outcome.timings ? JSON.stringify(outcome.timings) : null,
        outcome.diagnosis ? JSON.stringify(outcome.diagnosis) : null,
        outcome.valueStats ? JSON.stringify(outcome.valueStats) : null,
      ],
    );
    const checkId = inserted.rows[0]!.id;

    // Deprecation/Sunset: keep the latest announcement on the monitor (cleared
    // when a response no longer carries one) and record each new one once.
    if (outcome.httpStatus !== null) {
      await tx.query("UPDATE monitors SET deprecation = $2::jsonb WHERE id = $1", [monitor.id, outcome.deprecation ? JSON.stringify(outcome.deprecation) : null]);
      if (outcome.deprecation) {
        await tx.query(
          `INSERT INTO deprecation_notices (monitor_id, fingerprint, notice) VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (monitor_id, fingerprint) DO UPDATE SET last_seen_at = now()`,
          [monitor.id, deprecationFingerprint(outcome.deprecation), JSON.stringify(outcome.deprecation)],
        );
      }
    }

    // During planned maintenance the API is expected to misbehave: record the
    // check, but don't let it touch incidents, streaks, baselines or drift.
    if (maintenance) {
      await tx.query(
        "UPDATE monitors SET last_status = $2, last_checked_at = now(), lease_expires_at = NULL WHERE id = $1",
        [monitor.id, outcome.status],
      );
      return { checkId, outcome, transition: { action: { type: "none" as const }, incident: null }, maintenanceWindowId: maintenance.id };
    }

    // Schema baseline: learn from healthy responses until active, then record drift.
    if (monitor.driftDetection && outcome.observedSchema) {
      if (baseline?.status === "active") {
        if (outcome.schemaChanges.length > 0) {
          await recordDrift(tx, {
            monitorId: monitor.id,
            baselineId: baseline.id,
            checkId,
            changes: outcome.schemaChanges,
            observed: outcome.observedSchema,
          });
        }
      } else if (outcome.status !== "failed") {
        await learnFromObservation(tx, monitor.id, outcome.observedSchema, monitor.baselineSamples);
      }
    }

    if (outcome.valueStats && outcome.status !== "failed") await updateValueDrift(tx, monitor.id, checkId);

    // Opt-in: a failure blamed on our own connection is recorded but doesn't
    // count towards incidents (it says nothing about the API). The next check
    // after the connection returns judges the API normally.
    if (ctx.holdLocalFailures && outcome.status !== "passed" && outcome.diagnosis?.verdict === "local") {
      await tx.query("UPDATE monitors SET last_status = $2, last_checked_at = now(), lease_expires_at = NULL WHERE id = $1", [monitor.id, outcome.status]);
      ctx.logger.info("failure held back: likely our own connection", { monitorId: monitor.id, checkId });
      return { checkId, outcome, transition: { action: { type: "none" as const }, incident: null }, maintenanceWindowId: null };
    }

    const transition = await applyCheckToIncidents(tx, monitor, {
      id: checkId,
      status: outcome.status,
      failureKind: outcome.failureKind,
      errorMessage: outcome.errorMessage,
      httpStatus: outcome.httpStatus,
      latencyMs: outcome.latencyMs,
      diagnosis: outcome.diagnosis ? { verdict: outcome.diagnosis.verdict, summary: outcome.diagnosis.summary } : null,
    });

    await tx.query("UPDATE monitors SET lease_expires_at = NULL WHERE id = $1", [monitor.id]);

    if (transition.action.type === "open" || transition.action.type === "resolve") {
      ctx.logger.info(`incident ${transition.action.type === "open" ? "opened" : "resolved"}`, {
        monitorId: monitor.id,
        incidentId: transition.incident?.id,
        checkId,
      });
    }
    return { checkId, outcome, transition, maintenanceWindowId: null };
  });
}

/**
 * Value drift (valueStats.ts): compare the latest checks' value counts with
 * the ones before; open a finding when a field starts arriving null or empty,
 * and resolve it once that stops. Informational: never fails a check.
 */
async function updateValueDrift(tx: Queryable, monitorId: number, checkId: number): Promise<void> {
  const r = await tx.query<{ value_stats: ValueStats }>(
    `SELECT value_stats FROM checks
      WHERE monitor_id = $1 AND status <> 'failed' AND NOT in_maintenance AND value_stats IS NOT NULL
      ORDER BY id DESC LIMIT $2`,
    [monitorId, DEFAULT_VALUE_DRIFT.recent + 50],
  );
  const { findings, recentRate } = detectValueDrift(r.rows.map((x) => x.value_stats));
  for (const f of findings) {
    await tx.query(
      `INSERT INTO value_drifts (monitor_id, path, kind, before_rate, after_rate, first_check_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (monitor_id, path, kind) WHERE status = 'open'
       DO UPDATE SET after_rate = EXCLUDED.after_rate, last_seen_at = now()`,
      [monitorId, f.path, f.kind, f.beforeRate, f.afterRate, checkId],
    );
  }
  const open = await tx.query<{ id: number; path: string; kind: "became_null" | "became_empty" }>(
    "SELECT id, path, kind FROM value_drifts WHERE monitor_id = $1 AND status = 'open'",
    [monitorId],
  );
  for (const o of open.rows) {
    const rate = recentRate(o.path, o.kind);
    if (rate !== null && rate <= DEFAULT_VALUE_DRIFT.recoveredRate) {
      await tx.query("UPDATE value_drifts SET status = 'resolved', resolved_at = now(), after_rate = $2 WHERE id = $1", [o.id, rate]);
    }
  }
}
