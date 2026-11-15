/**
 * Executes one check for one monitor and classifies the outcome.
 *
 * This module does no database I/O: everything it needs (decrypted auth
 * headers, the OpenAPI validator, the schema baseline, latency history) is
 * passed in, and it returns a plain result object. That keeps the pipeline
 * deterministic and unit-testable; persistence and incident handling live in
 * the service layer.
 *
 * Pipeline (first failing stage determines `failureKind`):
 *   request (with bounded retries) → transport errors
 *   → HTTP status            → http_error
 *   → content type           → unexpected_content_type
 *   → JSON parse             → invalid_json
 *   → OpenAPI validation     → contract_violation
 *   → user assertions        → assertion_failed
 *   → schema drift           → schema_drift
 *   → latency baseline       → latency_anomaly (status "degraded", not "failed")
 */
import { setTimeout as sleep } from "node:timers/promises";
import { evaluateAssertions, type Assertion, type AssertionResult } from "../contract/assertions.ts";
import type { ContractIssue, OperationValidator } from "../contract/openapi.ts";
import { diffSchemas, hasBreaking, inferSchema, type SchemaChange, type SchemaNode } from "../contract/schemaInference.ts";
import type { SsrfPolicy } from "../security/ssrf.ts";
import { parsePath, pathsOverlap, resolvePath, type PathSegment } from "../contract/path.ts";
import { httpRequest, RequestError, type HttpRequestOptions, type HttpResponse, type PhaseTimings } from "./httpClient.ts";
import type { Diagnosis } from "./diagnosis.ts";
import { parseDeprecation, type DeprecationNotice } from "../contract/deprecation.ts";
import { computeValueStats, type ValueStats } from "../contract/valueStats.ts";
import { evaluateLatency, type LatencyBaseline, type LatencyVerdict } from "./latency.ts";
import { runSetupStep, SetupStepError, type SetupStepRuntime } from "./setupStep.ts";

export type CheckStatus = "passed" | "degraded" | "failed";

export type FailureKind =
  | "timeout"
  | "network_error"
  | "blocked"
  | "response_too_large"
  | "redirect_error"
  | "http_error"
  | "unexpected_content_type"
  | "invalid_json"
  | "contract_violation"
  | "assertion_failed"
  | "schema_drift"
  | "latency_anomaly"
  | "configuration_error"
  | "setup_failed";

export interface CheckTarget {
  url: string;
  method: string;
  headers: Record<string, string>;
  requestBody: string | null;
  timeoutMs: number;
  followRedirects: boolean;
  maxRetries: number;
  expectedStatusCodes: number[] | null;
  assertions: Assertion[];
  driftDetection: boolean;
  schemaIgnorePaths: string[];
  /** Consumer-driven contract: fields the client reads. Empty = the whole response matters. */
  consumedPaths?: string[];
}

export interface CheckDependencies {
  policy: SsrfPolicy;
  maxResponseBytes: number;
  /** Decrypted credential headers. Never logged or persisted. */
  authHeaders?: Record<string, string>;
  /** Decrypted setup step (e.g. login) to run before the request. */
  setupStep?: SetupStepRuntime | null;
  validator?: OperationValidator | null;
  /** Only an *active* baseline is used for diffing; learning baselines are not. */
  activeBaseline?: SchemaNode | null;
  latencyBaseline?: LatencyBaseline | null;
  request?: (opts: HttpRequestOptions) => Promise<HttpResponse>;
  sleep?: (ms: number) => Promise<unknown>;
  random?: () => number;
}

export interface CheckOutcome {
  status: CheckStatus;
  failureKind: FailureKind | null;
  errorMessage: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  ttfbMs: number | null;
  contentType: string | null;
  responseBytes: number | null;
  finalUrl: string | null;
  attempts: number;
  assertionResults: AssertionResult[];
  contractIssues: ContractIssue[];
  schemaChanges: SchemaChange[];
  /** Structure of the response body (no values). Null if no JSON body. */
  observedSchema: SchemaNode | null;
  latency: LatencyVerdict | null;
  /** Where the time went in the final attempt (null if no request was made). */
  timings: PhaseTimings | null;
  /** "Is it me or them?" verdict for bad checks; filled in by the service layer. */
  diagnosis: Diagnosis | null;
  /** Deprecation/Sunset announced in the response headers (null: none, or no response). */
  deprecation: DeprecationNotice | null;
  /** Counts per field (present / null / empty), never values; for value drift. */
  valueStats: ValueStats | null;
  startedAt: Date;
  finishedAt: Date;
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_ERROR_LENGTH = 500;

function isRetryable(err: unknown, res: HttpResponse | null): boolean {
  if (err instanceof RequestError) return err.kind === "timeout" || err.kind === "network_error";
  return res !== null && RETRYABLE_STATUS.has(res.status);
}

/** Exponential backoff with "full jitter": a random delay in [0, base·2^attempt]. */
export function backoffDelay(attempt: number, baseMs: number, capMs: number, random: () => number = Math.random): number {
  return Math.round(random() * Math.min(capMs, baseMs * 2 ** attempt));
}

export async function runCheck(target: CheckTarget, deps: CheckDependencies): Promise<CheckOutcome> {
  const request = deps.request ?? httpRequest;
  const wait = deps.sleep ?? sleep;
  const random = deps.random ?? Math.random;
  const startedAt = new Date();

  const outcome: CheckOutcome = {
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
    startedAt,
    finishedAt: startedAt,
  };
  const finish = (status: CheckStatus, kind: FailureKind | null, message: string | null): CheckOutcome => {
    outcome.status = status;
    outcome.failureKind = kind;
    outcome.errorMessage = message && message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH - 1)}…` : message;
    outcome.finishedAt = new Date();
    return outcome;
  };

  // ---- 0. Setup step (e.g. login → token). Extracted values become headers.
  let injected: Record<string, string> = {};
  if (deps.setupStep) {
    try {
      injected = await runSetupStep(deps.setupStep, {
        request,
        policy: deps.policy,
        timeoutMs: target.timeoutMs,
        maxResponseBytes: deps.maxResponseBytes,
      });
    } catch (err) {
      outcome.attempts = 1;
      return finish("failed", "setup_failed", err instanceof SetupStepError ? err.message : "Setup step failed");
    }
  }

  // ---- 1. Request, retrying transient failures a bounded number of times.
  let res: HttpResponse | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= target.maxRetries; attempt++) {
    if (attempt > 0) await wait(backoffDelay(attempt, 250, 4000, random));
    outcome.attempts = attempt + 1;
    res = null;
    lastError = null;
    try {
      res = await request({
        url: target.url,
        method: target.method,
        headers: { ...target.headers, ...(deps.authHeaders ?? {}), ...injected },
        body: target.requestBody,
        timeoutMs: target.timeoutMs,
        maxResponseBytes: deps.maxResponseBytes,
        maxRedirects: target.followRedirects ? 5 : 0,
        policy: deps.policy,
      });
    } catch (err) {
      lastError = err;
    }
    if (!isRetryable(lastError, res)) break;
  }

  if (!res) {
    if (lastError instanceof RequestError) {
      outcome.timings = lastError.timings;
      return finish("failed", lastError.kind, lastError.message);
    }
    return finish("failed", "network_error", lastError instanceof Error ? lastError.message : "Unknown error");
  }

  outcome.httpStatus = res.status;
  outcome.latencyMs = res.latencyMs;
  outcome.ttfbMs = res.ttfbMs;
  outcome.timings = res.timings ?? null;
  outcome.deprecation = parseDeprecation(res.headers);
  outcome.responseBytes = res.body.length;
  outcome.finalUrl = res.finalUrl;
  const contentTypeHeader = res.headers["content-type"] ?? null;
  outcome.contentType = contentTypeHeader;
  const mediaType = contentTypeHeader ? contentTypeHeader.split(";")[0]!.trim().toLowerCase() : null;

  // ---- 2. HTTP status
  const expected = target.expectedStatusCodes;
  const statusOk = expected && expected.length > 0 ? expected.includes(res.status) : res.status >= 200 && res.status < 300;
  if (!statusOk) {
    const want = expected && expected.length > 0 ? expected.join(", ") : "2xx";
    return finish("failed", "http_error", `HTTP ${res.status} (expected ${want})`);
  }

  // ---- 3/4. Content type and JSON parsing
  const hasBody = res.body.length > 0 && target.method !== "HEAD";
  let body: unknown = undefined;
  if (hasBody) {
    const isJson = mediaType !== null && (mediaType === "application/json" || mediaType.endsWith("+json"));
    if (!isJson) {
      return finish("failed", "unexpected_content_type", `Expected a JSON response but received ${contentTypeHeader ?? "no content type"}`);
    }
    try {
      body = JSON.parse(res.body.toString("utf8"));
    } catch (err) {
      return finish("failed", "invalid_json", `Response body is not valid JSON: ${(err as Error).message}`);
    }
    outcome.observedSchema = inferSchema(body);
    outcome.valueStats = computeValueStats(body);
  }

  // ---- 5. OpenAPI contract
  if (deps.validator) {
    outcome.contractIssues = deps.validator.validate({ status: res.status, headers: res.headers, mediaType, body, hasBody });
  }

  // ---- 6. User assertions
  outcome.assertionResults = evaluateAssertions(target.assertions, {
    status: res.status,
    headers: res.headers,
    body,
    latencyMs: res.latencyMs,
  });

  // ---- 7. Schema drift against the accepted baseline
  if (target.driftDetection && deps.activeBaseline && outcome.observedSchema) {
    outcome.schemaChanges = diffSchemas(deps.activeBaseline, outcome.observedSchema, { ignorePaths: target.schemaIgnorePaths });
  }

  // ---- 7b. Consumer-driven contract: the consumed fields must exist, and
  // problems elsewhere in the body are informational for this consumer.
  const consumed = (target.consumedPaths ?? []).map((p) => ({ raw: p, segments: parsePath(p) }));
  if (consumed.length > 0) {
    applyConsumerContract(outcome, consumed.map((c) => c.segments));
    if (body !== undefined) {
      for (const c of consumed) {
        const missing = resolvePath(body, c.segments).filter((m) => !m.found);
        for (const m of missing.slice(0, 5)) {
          outcome.contractIssues.push({ kind: "body", path: m.path, severity: "error", message: `${m.path}: field used by this consumer is missing` });
        }
      }
    }
  }

  const failedAssertions = outcome.assertionResults.filter((r) => !r.passed);
  const blockingIssues = outcome.contractIssues.filter((i) => i.severity !== "info");
  if (blockingIssues.length > 0) {
    const first = blockingIssues[0]!.message;
    const more = blockingIssues.length > 1 ? ` (+${blockingIssues.length - 1} more)` : "";
    const label = deps.validator ? "OpenAPI contract violated" : "Consumer contract violated";
    return finish("failed", "contract_violation", `${label}: ${first}${more}`);
  }
  if (failedAssertions.length > 0) {
    const more = failedAssertions.length > 1 ? ` (+${failedAssertions.length - 1} more)` : "";
    return finish("failed", "assertion_failed", `Assertion failed: ${failedAssertions[0]!.message}${more}`);
  }
  if (hasBreaking(outcome.schemaChanges)) {
    const breaking = outcome.schemaChanges.filter((c) => c.severity === "breaking");
    const more = breaking.length > 1 ? ` (+${breaking.length - 1} more)` : "";
    return finish("failed", "schema_drift", `Schema drift: ${breaking[0]!.message}${more}`);
  }

  // ---- 8. Latency (only meaningful for otherwise-healthy responses)
  outcome.latency = evaluateLatency(res.latencyMs, deps.latencyBaseline ?? null);
  if (outcome.latency.anomalous) return finish("degraded", "latency_anomaly", `Latency anomaly: ${outcome.latency.reason}`);

  return finish("passed", null, null);
}

/**
 * Downgrade schema changes and body contract issues that don't touch any
 * consumed path. Status, content-type and header issues always count.
 */
export function applyConsumerContract(outcome: Pick<CheckOutcome, "schemaChanges" | "contractIssues">, consumed: PathSegment[][]): void {
  const relevant = (path: string | null | undefined) => !!path && consumed.some((c) => pathsOverlap(path, c));
  outcome.schemaChanges = outcome.schemaChanges.map((c) =>
    relevant(c.path) || relevant(c.to) ? c : { ...c, severity: "non_breaking" as const, outsideConsumerContract: true },
  );
  outcome.contractIssues = outcome.contractIssues.map((i) =>
    i.kind !== "body" || relevant(i.path) ? { ...i, severity: i.severity ?? "error" } : { ...i, severity: "info" as const },
  );
}
