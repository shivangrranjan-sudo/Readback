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

export type CheckTrigger = "manual" | "scheduled";

const LATENCY_WINDOW = 100;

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

  return runCheck(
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
         observed_schema, latency, baseline_id, started_at, finished_at, in_maintenance)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb,$18,$19,$20,$21)
       RETURNING id`,
      [
        monitor.id, trigger, outcome.status, outcome.failureKind, outcome.errorMessage, outcome.httpStatus,
        outcome.latencyMs, outcome.ttfbMs, outcome.contentType, outcome.responseBytes, outcome.finalUrl,
        outcome.attempts, JSON.stringify(outcome.assertionResults), JSON.stringify(outcome.contractIssues),
        JSON.stringify(outcome.schemaChanges), outcome.observedSchema ? JSON.stringify(outcome.observedSchema) : null,
        outcome.latency ? JSON.stringify(outcome.latency) : null, baseline?.id ?? null,
        outcome.startedAt, outcome.finishedAt, maintenance !== null,
      ],
    );
    const checkId = inserted.rows[0]!.id;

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

    const transition = await applyCheckToIncidents(tx, monitor, {
      id: checkId,
      status: outcome.status,
      failureKind: outcome.failureKind,
      errorMessage: outcome.errorMessage,
      httpStatus: outcome.httpStatus,
      latencyMs: outcome.latencyMs,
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
