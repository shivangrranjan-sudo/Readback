/**
 * Builds the evidence an LLM is allowed to see about an incident.
 *
 * The rule is "structure, never data": failure kinds, HTTP status codes,
 * latencies, JSON *paths*, schema-change kinds and check ids. Never response
 * bodies or values, never headers, never credentials, never URL query
 * strings. Error messages are only passed through for failure kinds whose
 * messages Readback generates without echoing response content; for
 * the others a summary is rebuilt from structured fields.
 *
 * Every element carries the id of the check it came from, so the model can
 * cite it and the grounding validator can verify citations.
 */
import type { Queryable } from "../db/database.ts";
import { notFound } from "../lib/errors.ts";
import { redactString } from "../lib/logger.ts";
import type { SchemaChange } from "../contract/schemaInference.ts";

/** Failure kinds whose stored error message never contains response content. */
const SAFE_MESSAGE_KINDS = new Set([
  "timeout", "network_error", "blocked", "redirect_error", "response_too_large", "http_error", "unexpected_content_type", "setup_failed",
]);

export interface EvidenceCheck {
  checkId: number;
  at: string;
  status: string;
  failureKind: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  attempts: number;
  summary: string | null;
  contractIssues: { kind: string; path: string | null; keyword: string | null; blocking: boolean }[];
  failedAssertions: string[];
  schemaChanges: Pick<SchemaChange, "kind" | "severity" | "path" | "from" | "to" | "expectedTypes" | "actualTypes">[];
}

export interface IncidentEvidence {
  incident: { id: number; category: string; title: string; status: string; openedAt: string; resolvedAt: string | null; failureCount: number };
  monitor: { method: string; endpoint: string; validatesOpenApi: boolean; driftDetection: boolean; failureThreshold: number };
  timeline: { kind: string; checkId: number | null; at: string; categoryFrom?: string; categoryTo?: string }[];
  /** The last check before the incident opened (shows what changed), if any. */
  lastHealthyCheck: EvidenceCheck | null;
  checks: EvidenceCheck[];
  latencyBaseline: { medianMs: number; samples: number } | null;
}

const MAX_CHECKS = 20;
/** Of those, how many come from the start of the incident; the rest are the most recent. */
const OPENING_CHECKS = 5;

interface CheckRow {
  id: number;
  started_at: Date;
  status: string;
  failure_kind: string | null;
  http_status: number | null;
  latency_ms: number | null;
  attempts: number;
  error_message: string | null;
  contract_issues: { kind: string; path: string | null; keyword?: string; severity?: string }[];
  assertion_results: { passed: boolean; description: string }[];
  schema_changes: SchemaChange[];
}

/** Endpoint without query string, credentials or fragment. */
function safeEndpoint(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

function toEvidenceCheck(r: CheckRow): EvidenceCheck {
  const issues = (r.contract_issues ?? []).map((i) => ({
    kind: i.kind,
    path: i.path,
    keyword: i.keyword ?? null,
    blocking: i.severity !== "info",
  }));
  const failedAssertions = (r.assertion_results ?? []).filter((a) => !a.passed).map((a) => a.description);
  const changes = (r.schema_changes ?? []).map((c) => ({
    kind: c.kind, severity: c.severity, path: c.path, from: c.from, to: c.to, expectedTypes: c.expectedTypes, actualTypes: c.actualTypes,
  }));

  let summary: string | null = null;
  if (r.failure_kind && SAFE_MESSAGE_KINDS.has(r.failure_kind) && r.error_message) {
    summary = redactString(r.error_message).slice(0, 200);
  } else if (r.failure_kind === "invalid_json") {
    summary = "Response body is not valid JSON"; // parser messages can quote the body
  } else if (r.failure_kind === "contract_violation") {
    summary = `${issues.filter((i) => i.blocking).length} contract issue(s)`;
  } else if (r.failure_kind === "assertion_failed") {
    summary = `${failedAssertions.length} assertion(s) failed`;
  } else if (r.failure_kind === "schema_drift") {
    summary = `${changes.filter((c) => c.severity === "breaking").length} breaking schema change(s) vs baseline`;
  } else if (r.failure_kind === "latency_anomaly") {
    summary = `Latency ${r.latency_ms}ms flagged as anomalous`;
  }

  return {
    checkId: r.id,
    at: r.started_at.toISOString(),
    status: r.status,
    failureKind: r.failure_kind,
    httpStatus: r.http_status,
    latencyMs: r.latency_ms,
    attempts: r.attempts,
    summary,
    contractIssues: issues.slice(0, 20),
    failedAssertions: failedAssertions.slice(0, 20),
    schemaChanges: changes.slice(0, 20),
  };
}

const CHECK_COLUMNS = `id, started_at, status, failure_kind, http_status, latency_ms, attempts, error_message,
  contract_issues, assertion_results, schema_changes`;

export async function buildIncidentEvidence(db: Queryable, incidentId: number): Promise<IncidentEvidence> {
  const inc = await db.query<{
    id: number; monitor_id: number; category: string; title: string; status: string; opened_at: Date; resolved_at: Date | null;
    failure_count: number; first_check_id: number | null; resolving_check_id: number | null;
    url: string; method: string; openapi_spec_id: number | null; drift_detection: boolean; failure_threshold: number;
  }>(
    `SELECT i.*, m.url, m.method, m.openapi_spec_id, m.drift_detection, m.failure_threshold
       FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.id = $1`,
    [incidentId],
  );
  const i = inc.rows[0];
  if (!i) throw notFound("Incident");

  const events = await db.query<{ kind: string; check_id: number | null; created_at: Date; details: Record<string, unknown> }>(
    "SELECT kind, check_id, created_at, details FROM incident_events WHERE incident_id = $1 ORDER BY id",
    [incidentId],
  );

  // A long incident has far more checks than we can send. The informative
  // ones are at the two ends: how it started, and what is happening now (or
  // how it ended). Take the first few and the most recent, without overlap.
  const range = `monitor_id = $1 AND id >= COALESCE($2::bigint, 0) AND ($3::bigint IS NULL OR id <= $3)`;
  const rangeParams = [i.monitor_id, i.first_check_id, i.resolving_check_id];
  const firstChecks = await db.query<CheckRow>(
    `SELECT ${CHECK_COLUMNS} FROM checks WHERE ${range} ORDER BY id LIMIT ${OPENING_CHECKS}`,
    rangeParams,
  );
  const lastOpeningId = firstChecks.rows.at(-1)?.id ?? 0;
  const latestChecks = await db.query<CheckRow>(
    `SELECT ${CHECK_COLUMNS} FROM checks WHERE ${range} AND id > $4 ORDER BY id DESC LIMIT ${MAX_CHECKS - OPENING_CHECKS}`,
    [...rangeParams, lastOpeningId],
  );
  const checks = { rows: [...firstChecks.rows, ...latestChecks.rows.reverse()] };
  const before = i.first_check_id
    ? await db.query<CheckRow>(
        `SELECT ${CHECK_COLUMNS} FROM checks WHERE monitor_id = $1 AND id < $2 AND status = 'passed' ORDER BY id DESC LIMIT 1`,
        [i.monitor_id, i.first_check_id],
      )
    : { rows: [] as CheckRow[] };

  let latencyBaseline: IncidentEvidence["latencyBaseline"] = null;
  if (i.category === "latency_anomaly") {
    const lb = await db.query<{ median: number | null; n: number }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms)::float AS median, count(*)::int AS n
         FROM (SELECT latency_ms FROM checks WHERE monitor_id = $1 AND status = 'passed' AND latency_ms IS NOT NULL
                 AND id < COALESCE($2::bigint, 9223372036854775807) ORDER BY id DESC LIMIT 100) t`,
      [i.monitor_id, i.first_check_id],
    );
    if (lb.rows[0]?.median != null) latencyBaseline = { medianMs: Math.round(lb.rows[0].median), samples: lb.rows[0].n };
  }

  return {
    incident: {
      id: i.id, category: i.category, title: i.title, status: i.status,
      openedAt: i.opened_at.toISOString(), resolvedAt: i.resolved_at?.toISOString() ?? null, failureCount: i.failure_count,
    },
    monitor: {
      method: i.method, endpoint: safeEndpoint(i.url), validatesOpenApi: i.openapi_spec_id !== null,
      driftDetection: i.drift_detection, failureThreshold: i.failure_threshold,
    },
    timeline: events.rows.map((e) => ({
      kind: e.kind,
      checkId: e.check_id,
      at: e.created_at.toISOString(),
      ...(e.kind === "category_changed" ? { categoryFrom: String(e.details.from), categoryTo: String(e.details.to) } : {}),
    })),
    lastHealthyCheck: before.rows[0] ? toEvidenceCheck(before.rows[0]) : null,
    checks: checks.rows.map(toEvidenceCheck),
    latencyBaseline,
  };
}

/** All check ids the model may legitimately cite. */
export function citableCheckIds(e: IncidentEvidence): Set<number> {
  const ids = new Set(e.checks.map((c) => c.checkId));
  if (e.lastHealthyCheck) ids.add(e.lastHealthyCheck.checkId);
  for (const t of e.timeline) if (t.checkId !== null) ids.add(t.checkId);
  return ids;
}
