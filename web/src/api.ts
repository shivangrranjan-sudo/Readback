/** Minimal typed client for the Readback REST API. */

const TOKEN_KEY = "readback.apiToken";

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable: token lives for this page only */
  }
}

export class ApiError extends Error {
  status: number;
  details: unknown;
  /** The parsed response body, when the server sent one. */
  body: unknown;
  constructor(status: number, message: string, details?: unknown, body?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
    this.body = body;
  }
}

const listeners = new Set<() => void>();
/** Notified when the server rejects our token. */
export const onUnauthorized = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/**
 * Identical GETs that are already in flight share one request. When a live
 * update arrives, the sidebar, the page and the activity feed may all reload
 * the same endpoint at the same moment; this keeps that to one round trip.
 */
const inflight = new Map<string, Promise<unknown>>();

export function api<T = any>(method: string, path: string, body?: unknown, token = getToken()): Promise<T> {
  if (method !== "GET" || body !== undefined) return request<T>(method, path, body, token);
  const key = `${token ?? ""}|${path}`;
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const p = request<T>(method, path, body, token).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function request<T>(method: string, path: string, body: unknown, token: string | null): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      authorization: `Bearer ${token ?? ""}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    listeners.forEach((fn) => fn());
    throw new ApiError(401, "Unauthorized");
  }
  if (res.status === 204) return null as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = data?.error;
    const details = Array.isArray(err?.details)
      ? err.details.map((d: { path: string; message: string }) => (d.path ? `${d.path}: ${d.message}` : d.message)).join("\n")
      : "";
    throw new ApiError(res.status, [err?.message ?? `HTTP ${res.status}`, details].filter(Boolean).join("\n"), err?.details, data);
  }
  return data as T;
}

// ---- shared types (subset of what the API returns)

export type CheckStatus = "passed" | "degraded" | "failed";

export interface DashboardMonitor {
  id: number;
  name: string;
  url: string;
  method: string;
  enabled: boolean;
  lastStatus: CheckStatus | null;
  lastCheckedAt: string | null;
  intervalSeconds: number;
  hasSpec: boolean;
  lastLatencyMs: number | null;
  openIncident: { id: number; category: string; title: string; openedAt: string } | null;
  openDrifts: number;
  baselineStatus: "learning" | "active" | null;
  inMaintenance: boolean;
  recentStatuses: CheckStatus[];
  /** Latency of the same checks as recentStatuses (null = no response). */
  recentLatencies: (number | null)[];
  nextRunAt: string;
  /** Judged checks in the last 24 hours (maintenance excluded). */
  checks24h: number;
  uptime24h: number | null;
  /** Share of the last 24 h Readback was running (null: monitor is brand new). */
  coverage24h: number | null;
  /** Scheduled checks that didn't happen in the last 24 h because Readback wasn't running. */
  missedChecks24h: number;
  /** A Deprecation/Sunset announcement from the API's response headers. */
  deprecation: DeprecationNotice | null;
}

export interface DeprecationNotice {
  deprecated: boolean;
  since: string | null;
  sunset: string | null;
  link: string | null;
}

/** A field that started arriving null or empty (counts only, never values). */
export interface ValueDrift {
  id: number;
  path: string;
  kind: "became_null" | "became_empty";
  beforeRate: number;
  afterRate: number;
  status: "open" | "resolved";
  firstCheckId: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}

/** A period when no worker was running, so nothing was checked. */
export interface ObservationGap {
  /** Null for the ongoing gap (not running right now). */
  id: number | null;
  startedAt: string;
  endedAt: string | null;
  source: "heartbeat" | "check_history";
  durationSeconds: number;
  /** Scheduled checks this gap cost, across monitors (coverage report only). */
  missedChecks?: number;
}

export interface CoverageReport {
  hours: number;
  from: string;
  to: string;
  observer: { running: boolean; watchingSince: string; lastSeenAt: string } | null;
  coveragePct: number | null;
  blindSeconds: number;
  missedChecks: number;
  gaps: ObservationGap[];
  monitors: { monitorId: number; name: string; coveragePct: number | null; blindSeconds: number; missedChecks: number }[];
}

export type RequestPhase = "dns" | "connect" | "tls" | "wait" | "download";

export interface PhaseTimings {
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  waitMs: number | null;
  downloadMs: number | null;
  failedDuring: RequestPhase | null;
}

export type Verdict = "local" | "remote" | "config" | "unclear";
export type Evidence = "strong" | "moderate" | "weak";

export interface Diagnosis {
  verdict: Verdict;
  /** How much the evidence supports the verdict (absent on diagnoses stored before it existed). */
  evidence?: Evidence;
  summary: string;
  reasons: string[];
  slowestPhase: { phase: RequestPhase; ms: number; typicalMs: number } | null;
  probe: {
    checkedAt: string;
    reachable: boolean;
    slow: boolean;
    targets: { host: string; reachable: boolean; latencyMs: number | null; error: string | null }[];
  } | null;
}

export type ActivityType =
  | "incident.opened"
  | "incident.resolved"
  | "incident.category_changed"
  | "drift.detected"
  | "alert.delivered"
  | "alert.failed"
  | "maintenance.started"
  | "monitor.created"
  | "observer.gap"
  | "deprecation.announced"
  | "value_drift.detected";

export interface ActivityItem {
  type: ActivityType;
  at: string;
  monitorId: number | null;
  monitorName: string | null;
  incidentId: number | null;
  driftId: number | null;
  title: string | null;
  detail: string | null;
}

export interface Monitor {
  id: number;
  name: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  requestBody: string | null;
  auth: { type: string; headerName?: string; configured: true } | null;
  assertions: unknown[];
  expectedStatusCodes: number[] | null;
  openapi: { specId: number; method: string; path: string } | null;
  driftDetection: boolean;
  schemaIgnorePaths: string[];
  consumedPaths: string[];
  setupStep: SetupStepPublic | null;
  deprecation: DeprecationNotice | null;
  baselineSamples: number;
  intervalSeconds: number;
  timeoutMs: number;
  followRedirects: boolean;
  maxRetries: number;
  failureThreshold: number;
  recoveryThreshold: number;
  enabled: boolean;
  lastStatus: CheckStatus | null;
  lastCheckedAt: string | null;
  nextRunAt: string;
}

export interface CheckSummary {
  id: number;
  trigger: string;
  status: CheckStatus;
  failureKind: string | null;
  errorMessage: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  startedAt: string;
  attempts: number;
  inMaintenance?: boolean;
  /** "Is it me or them?" verdict for bad checks, and how strong its evidence is. */
  verdict?: Verdict | null;
  evidence?: Evidence | null;
  contractIssueCount?: number;
  failedAssertionCount?: number;
  schemaChangeCount?: number;
}

export interface SchemaChange {
  kind: string;
  severity: "breaking" | "non_breaking";
  path: string;
  message: string;
  from?: string;
  to?: string;
  outsideConsumerContract?: boolean;
}

export interface CheckDetail extends CheckSummary {
  contentType: string | null;
  responseBytes: number | null;
  ttfbMs: number | null;
  finalUrl: string | null;
  assertionResults: { index: number; description: string; passed: boolean; expected: unknown; actual: unknown; message: string | null }[];
  contractIssues: { kind: string; path: string | null; message: string; severity?: "error" | "info" }[];
  schemaChanges: SchemaChange[];
  observedSchema: SchemaNode | null;
  latency: { anomalous: boolean; reason: string; thresholdMs: number | null } | null;
  timings?: PhaseTimings | null;
  diagnosis?: Diagnosis | null;
  /** Results of the checks just before and after this one (null: none). */
  previousStatus?: CheckStatus | null;
  nextStatus?: CheckStatus | null;
}

export interface SchemaNode {
  types: string[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
  items?: SchemaNode;
}

export interface Drift {
  id: number;
  baselineId: number;
  severity: "breaking" | "non_breaking";
  changes: SchemaChange[];
  status: "open" | "accepted" | "superseded";
  occurrences: number;
  firstCheckId: number | null;
  lastCheckId: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface Baseline {
  id: number;
  version: number;
  status: "learning" | "active" | "superseded";
  schema: SchemaNode | null;
  sampleCount: number;
  origin: string;
  createdAt: string;
  activatedAt: string | null;
}

export interface Incident {
  id: number;
  monitorId: number;
  monitorName: string;
  status: "open" | "resolved";
  category: string;
  title: string;
  failureCount: number;
  openedAt: string;
  resolvedAt: string | null;
}

export interface Spec {
  id: number;
  name: string;
  title: string | null;
  specVersion: string | null;
  openapiVersion: string;
  createdAt: string;
  operations?: { method: string; path: string; operationId: string | null; summary: string | null }[];
}

/** Fetch a text endpoint (e.g. /metrics) with the API token. */
export async function apiText(path: string): Promise<string> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${getToken() ?? ""}` } });
  if (res.status === 401) {
    listeners.forEach((fn) => fn());
    throw new ApiError(401, "Unauthorized");
  }
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return res.text();
}

export interface ImportResult {
  dryRun: boolean;
  created: string[];
  updated: string[];
  errors: { monitor: string; problems: string[] }[];
}

export interface Extraction {
  from: "body" | "header";
  path?: string;
  name?: string;
  toHeader: string;
  prefix?: string;
}

export interface SetupStepPublic {
  url: string;
  method: string;
  headers: Record<string, string>;
  extract: Extraction[];
  secretsConfigured: true;
}

export interface HistoryPoint {
  bucketStart: string;
  total: number;
  passed: number;
  degraded: number;
  failed: number;
  maintenance: number;
  uptimePercent: number | null;
  latencyAvg: number | null;
  latencyP50: number | null;
  latencyP95: number | null;
  latencyMax: number | null;
}

export interface MaintenanceWindow {
  id: number;
  monitorId: number | null;
  startsAt: string;
  endsAt: string;
  reason: string | null;
  createdAt: string;
}

export interface SpecChange {
  severity: "breaking" | "warning" | "info";
  kind: string;
  location: string;
  message: string;
}

export interface SpecComparison {
  from: { id: number; name: string };
  diff: {
    summary: { breaking: number; warning: number; info: number };
    operations: { method: string; path: string; status: "removed" | "added" | "changed"; changes: SpecChange[] }[];
  };
  affectedMonitors: {
    monitorId: number;
    monitorName: string;
    operation: string;
    operationRemoved: boolean;
    breaking: number;
    warnings: number;
    changes: SpecChange[];
  }[];
}

export interface IncidentAnalysisRecord {
  id: number;
  model: string;
  createdAt: string;
  inputTokens: number | null;
  outputTokens: number | null;
  reused?: boolean;
  analysis: {
    summary: string;
    observedFacts: { statement: string; checkIds: number[] }[];
    hypotheses: { statement: string; confidence: "low" | "medium" | "high"; supportingCheckIds: number[] }[];
    suggestedNextSteps: string[];
    insufficientEvidence: boolean;
    insufficientEvidenceReason: string;
  };
  grounding: { grounded: boolean; violations: { item: string; problem: string }[] };
}
