import dns from "node:dns/promises";
import type { DeprecationNotice } from "../contract/deprecation.ts";
import type { AppContext } from "../context.ts";
import type { Assertion } from "../contract/assertions.ts";
import { findOperation } from "../contract/openapi.ts";
import type { Queryable } from "../db/database.ts";
import { badRequest, notFound } from "../lib/errors.ts";
import { encryptSecret, decryptSecret } from "../security/secrets.ts";
import {
  BlockedDestinationError,
  assertUrlAllowed,
  blockedAddressReason,
  isAllowListed,
  validateMonitorUrl,
} from "../security/ssrf.ts";
import {
  MONITOR_DEFAULTS,
  authHeadersOf,
  authMetaOf,
  serialiseBody,
  type AuthMeta,
  type AuthSecret,
  type SetupStepInput,
  type MonitorCreate,
  type MonitorPatch,
} from "./monitorInput.ts";
import type { SetupStepPublic, SetupStepRuntime, SetupStepSecret } from "../monitoring/setupStep.ts";

// Encryption purposes are bound into every stored ciphertext as associated data,
// so they are permanent format identifiers (they predate the Readback name).
// Changing one makes every secret already stored with it undecryptable.
export const AUTH_PURPOSE = "contractpulse:monitor-auth";
export const SETUP_PURPOSE = "contractpulse:monitor-setup-step";
const DNS_PRECHECK_TIMEOUT_MS = 3000;

export interface Monitor {
  id: number;
  name: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  requestBody: string | null;
  auth: AuthMeta | null;
  authEncrypted: string | null;
  assertions: Assertion[];
  expectedStatusCodes: number[] | null;
  openapi: { specId: number; method: string; path: string } | null;
  driftDetection: boolean;
  schemaIgnorePaths: string[];
  consumedPaths: string[];
  setupStep: SetupStepPublic | null;
  setupSecretEncrypted: string | null;
  /** Latest Deprecation/Sunset announcement from the API's response headers. */
  deprecation: DeprecationNotice | null;
  baselineSamples: number;
  intervalSeconds: number;
  timeoutMs: number;
  followRedirects: boolean;
  maxRetries: number;
  failureThreshold: number;
  recoveryThreshold: number;
  enabled: boolean;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  nextRunAt: Date;
  lastCheckedAt: Date | null;
  lastStatus: "passed" | "degraded" | "failed" | null;
  latencyBaselineSince: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface MonitorRow {
  id: number;
  name: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  request_body: string | null;
  auth_meta: AuthMeta | null;
  auth_encrypted: string | null;
  assertions: Assertion[];
  expected_status_codes: number[] | null;
  openapi_spec_id: number | null;
  openapi_method: string | null;
  openapi_path: string | null;
  drift_detection: boolean;
  schema_ignore_paths: string[];
  consumed_paths: string[];
  setup_step: SetupStepPublic | null;
  setup_secret_encrypted: string | null;
  deprecation: DeprecationNotice | null;
  baseline_samples: number;
  interval_seconds: number;
  timeout_ms: number;
  follow_redirects: boolean;
  max_retries: number;
  failure_threshold: number;
  recovery_threshold: number;
  enabled: boolean;
  consecutive_failures: number;
  consecutive_successes: number;
  next_run_at: Date;
  last_checked_at: Date | null;
  last_status: Monitor["lastStatus"];
  latency_baseline_since: Date;
  created_at: Date;
  updated_at: Date;
}

export function mapMonitor(r: MonitorRow): Monitor {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    method: r.method,
    headers: r.headers,
    requestBody: r.request_body,
    auth: r.auth_meta,
    authEncrypted: r.auth_encrypted,
    assertions: r.assertions,
    expectedStatusCodes: r.expected_status_codes,
    openapi:
      r.openapi_spec_id !== null ? { specId: r.openapi_spec_id, method: r.openapi_method!, path: r.openapi_path! } : null,
    driftDetection: r.drift_detection,
    schemaIgnorePaths: r.schema_ignore_paths,
    consumedPaths: r.consumed_paths,
    setupStep: r.setup_step,
    setupSecretEncrypted: r.setup_secret_encrypted,
    deprecation: r.deprecation ?? null,
    baselineSamples: r.baseline_samples,
    intervalSeconds: r.interval_seconds,
    timeoutMs: r.timeout_ms,
    followRedirects: r.follow_redirects,
    maxRetries: r.max_retries,
    failureThreshold: r.failure_threshold,
    recoveryThreshold: r.recovery_threshold,
    enabled: r.enabled,
    consecutiveFailures: r.consecutive_failures,
    consecutiveSuccesses: r.consecutive_successes,
    nextRunAt: r.next_run_at,
    lastCheckedAt: r.last_checked_at,
    lastStatus: r.last_status,
    latencyBaselineSince: r.latency_baseline_since,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** API representation: never includes secret material. */
export function publicMonitor(m: Monitor) {
  const { authEncrypted: _omit, setupSecretEncrypted: _omit2, ...rest } = m;
  return {
    ...rest,
    auth: m.auth ? { ...m.auth, configured: true } : null,
    setupStep: m.setupStep ? { ...m.setupStep, secretsConfigured: true } : null,
  };
}

export async function getMonitor(db: Queryable, id: number, opts: { forUpdate?: boolean } = {}): Promise<Monitor> {
  const r = await db.query<MonitorRow>(`SELECT * FROM monitors WHERE id = $1${opts.forUpdate ? " FOR UPDATE" : ""}`, [id]);
  if (!r.rows[0]) throw notFound("Monitor");
  return mapMonitor(r.rows[0]);
}

export async function listMonitors(db: Queryable): Promise<Monitor[]> {
  const r = await db.query<MonitorRow>("SELECT * FROM monitors ORDER BY id");
  return r.rows.map(mapMonitor);
}

export function decryptAuthHeaders(ctx: AppContext, m: Monitor): Record<string, string> {
  if (!m.authEncrypted) return {};
  const secret = JSON.parse(decryptSecret(ctx.keyRing, m.authEncrypted, AUTH_PURPOSE)) as AuthSecret;
  return authHeadersOf(secret);
}

/**
 * Early, user-friendly destination check at configuration time. The
 * authoritative enforcement happens at connect time in the HTTP client (DNS
 * answers can change), but rejecting obviously-internal targets here gives
 * immediate feedback.
 */
export async function checkDestination(ctx: AppContext, rawUrl: string): Promise<string> {
  let url: URL;
  try {
    url = validateMonitorUrl(rawUrl);
    assertUrlAllowed(url, ctx.policy);
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : "Invalid URL");
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!isAllowListed(ctx.policy, host, port) && !/^[\d.]+$|:/.test(host)) {
    try {
      // Bounded: a hanging resolver must not hang the API request. A timeout
      // is treated like any DNS failure (connect-time enforcement still applies).
      let timer: NodeJS.Timeout | undefined;
      const addrs = await Promise.race([
        dns.lookup(host, { all: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("DNS lookup timed out")), DNS_PRECHECK_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      for (const a of addrs) {
        const reason = blockedAddressReason(a.address);
        if (reason) throw new BlockedDestinationError(`Destination not allowed: ${host} resolves to ${reason}`);
      }
    } catch (err) {
      if (err instanceof BlockedDestinationError) throw badRequest(err.message);
      // DNS failure is not a configuration error — the monitor will report it.
    }
  }
  return url.toString();
}

export async function validateOpenapiTarget(db: Queryable, target: NonNullable<MonitorCreate["openapi"]>): Promise<void> {
  const r = await db.query<{ document: Record<string, unknown> }>("SELECT document FROM openapi_specs WHERE id = $1", [target.specId]);
  if (!r.rows[0]) throw badRequest(`OpenAPI spec ${target.specId} does not exist`);
  if (!findOperation(r.rows[0].document, target.method, target.path)) {
    throw badRequest(`Operation ${target.method} ${target.path} is not defined in spec ${target.specId}`);
  }
}

export function prepareHeaders(headers: Record<string, string>, isJsonBody: boolean): Record<string, string> {
  const out = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (isJsonBody && !out["content-type"]) out["content-type"] = "application/json";
  return out;
}

/** Split a setup step into its stored public part and encrypted secret part. */
async function prepareSetupStep(ctx: AppContext, step: SetupStepInput): Promise<{ publicPart: SetupStepPublic; encrypted: string }> {
  let body: ReturnType<typeof serialiseBody>;
  try {
    body = serialiseBody(step.body);
  } catch (err) {
    throw badRequest((err as Error).message);
  }
  const publicPart: SetupStepPublic = {
    url: await checkDestination(ctx, step.url),
    method: step.method,
    headers: prepareHeaders(step.headers, body.isJson),
    extract: step.extract,
  };
  const secret: SetupStepSecret = { body: body.body, bodyIsJson: body.isJson, auth: step.auth };
  return { publicPart, encrypted: encryptSecret(ctx.keyRing, JSON.stringify(secret), SETUP_PURPOSE) };
}

/** Decrypt a monitor's setup step for execution (in memory only). */
export function decryptSetupStep(ctx: AppContext, m: Monitor): SetupStepRuntime | null {
  if (!m.setupStep || !m.setupSecretEncrypted) return null;
  const secret = JSON.parse(decryptSecret(ctx.keyRing, m.setupSecretEncrypted, SETUP_PURPOSE)) as SetupStepSecret;
  return { ...m.setupStep, body: secret.body, authHeaders: secret.auth ? authHeadersOf(secret.auth) : {} };
}

export async function createMonitor(ctx: AppContext, input: MonitorCreate): Promise<Monitor> {
  const v = { ...MONITOR_DEFAULTS, ...input };
  const url = await checkDestination(ctx, v.url);
  const setup = v.setupStep ? await prepareSetupStep(ctx, v.setupStep) : null;
  if (v.openapi) await validateOpenapiTarget(ctx.db, v.openapi);

  let body: ReturnType<typeof serialiseBody>;
  try {
    body = serialiseBody(v.body);
  } catch (err) {
    throw badRequest((err as Error).message);
  }

  const auth = v.auth ?? null;
  const r = await ctx.db.query<MonitorRow>(
    `INSERT INTO monitors (
       name, url, method, headers, request_body, auth_meta, auth_encrypted, assertions,
       expected_status_codes, openapi_spec_id, openapi_method, openapi_path, drift_detection,
       schema_ignore_paths, baseline_samples, interval_seconds, timeout_ms, follow_redirects,
       max_retries, failure_threshold, recovery_threshold, enabled, consumed_paths, setup_step, setup_secret_encrypted)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb,$25)
     RETURNING *`,
    [
      v.name, url, v.method, JSON.stringify(prepareHeaders(v.headers, body.isJson)), body.body,
      auth ? JSON.stringify(authMetaOf(auth)) : null,
      auth ? encryptSecret(ctx.keyRing, JSON.stringify(auth), AUTH_PURPOSE) : null,
      JSON.stringify(v.assertions), v.expectedStatusCodes,
      v.openapi?.specId ?? null, v.openapi?.method ?? null, v.openapi?.path ?? null,
      v.driftDetection, v.schemaIgnorePaths, v.baselineSamples, v.intervalSeconds, v.timeoutMs,
      v.followRedirects, v.maxRetries, v.failureThreshold, v.recoveryThreshold, v.enabled, v.consumedPaths,
      setup ? JSON.stringify(setup.publicPart) : null, setup?.encrypted ?? null,
    ],
  );
  ctx.logger.info("monitor created", { monitorId: r.rows[0]!.id });
  return mapMonitor(r.rows[0]!);
}

export async function updateMonitor(ctx: AppContext, id: number, patch: MonitorPatch): Promise<Monitor> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown, cast = "") => {
    params.push(value);
    sets.push(`${column} = $${params.length}${cast}`);
  };

  if (patch.name !== undefined) set("name", patch.name);
  if (patch.url !== undefined) set("url", await checkDestination(ctx, patch.url));
  if (patch.method !== undefined) set("method", patch.method);
  if (patch.body !== undefined || patch.headers !== undefined) {
    const current = await getMonitor(ctx.db, id);
    // When only the headers change, the stored body keeps its nature: if it
    // was sent as JSON before (content-type added automatically at creation),
    // it must still be sent as JSON afterwards.
    let body: ReturnType<typeof serialiseBody> = {
      body: current.requestBody,
      isJson: current.requestBody !== null && /^application\/json\b/i.test(current.headers["content-type"] ?? ""),
    };
    if (patch.body !== undefined) {
      try {
        body = serialiseBody(patch.body);
      } catch (err) {
        throw badRequest((err as Error).message);
      }
      set("request_body", body.body);
    }
    set("headers", JSON.stringify(prepareHeaders(patch.headers ?? current.headers, body.isJson)), "::jsonb");
  }
  if (patch.auth !== undefined) {
    set("auth_meta", patch.auth ? JSON.stringify(authMetaOf(patch.auth)) : null, "::jsonb");
    set("auth_encrypted", patch.auth ? encryptSecret(ctx.keyRing, JSON.stringify(patch.auth), AUTH_PURPOSE) : null);
  }
  if (patch.assertions !== undefined) set("assertions", JSON.stringify(patch.assertions), "::jsonb");
  if (patch.expectedStatusCodes !== undefined) set("expected_status_codes", patch.expectedStatusCodes);
  if (patch.openapi !== undefined) {
    if (patch.openapi) await validateOpenapiTarget(ctx.db, patch.openapi);
    set("openapi_spec_id", patch.openapi?.specId ?? null);
    set("openapi_method", patch.openapi?.method ?? null);
    set("openapi_path", patch.openapi?.path ?? null);
  }
  if (patch.driftDetection !== undefined) set("drift_detection", patch.driftDetection);
  if (patch.schemaIgnorePaths !== undefined) set("schema_ignore_paths", patch.schemaIgnorePaths);
  if (patch.consumedPaths !== undefined) set("consumed_paths", patch.consumedPaths);
  if (patch.setupStep !== undefined) {
    const setup = patch.setupStep ? await prepareSetupStep(ctx, patch.setupStep) : null;
    set("setup_step", setup ? JSON.stringify(setup.publicPart) : null, "::jsonb");
    set("setup_secret_encrypted", setup?.encrypted ?? null);
  }
  if (patch.baselineSamples !== undefined) set("baseline_samples", patch.baselineSamples);
  if (patch.intervalSeconds !== undefined) {
    set("interval_seconds", patch.intervalSeconds);
    // Take effect now rather than after the old interval runs out: the next
    // run is never later than one new interval from now. (Skipped when the
    // monitor is being re-enabled, which already makes it due immediately.)
    if (patch.enabled !== true) {
      params.push(patch.intervalSeconds);
      sets.push(`next_run_at = LEAST(next_run_at, now() + make_interval(secs => $${params.length}::int))`);
    }
  }
  if (patch.timeoutMs !== undefined) set("timeout_ms", patch.timeoutMs);
  if (patch.followRedirects !== undefined) set("follow_redirects", patch.followRedirects);
  if (patch.maxRetries !== undefined) set("max_retries", patch.maxRetries);
  if (patch.failureThreshold !== undefined) set("failure_threshold", patch.failureThreshold);
  if (patch.recoveryThreshold !== undefined) set("recovery_threshold", patch.recoveryThreshold);
  if (patch.enabled !== undefined) {
    set("enabled", patch.enabled);
    // Re-enabling a monitor makes it due immediately.
    if (patch.enabled) sets.push("next_run_at = now()");
  }

  if (sets.length === 0) return getMonitor(ctx.db, id);
  sets.push("updated_at = now()");
  params.push(id);
  const r = await ctx.db.query<MonitorRow>(`UPDATE monitors SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`, params);
  if (!r.rows[0]) throw notFound("Monitor");
  return mapMonitor(r.rows[0]);
}

export async function deleteMonitor(ctx: AppContext, id: number): Promise<void> {
  const r = await ctx.db.query("DELETE FROM monitors WHERE id = $1", [id]);
  if (r.rowCount === 0) throw notFound("Monitor");
}

/** Reset the latency baseline window (e.g. after an intentional performance change). */
export async function resetLatencyBaseline(ctx: AppContext, id: number): Promise<Monitor> {
  const r = await ctx.db.query<MonitorRow>(
    "UPDATE monitors SET latency_baseline_since = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [id],
  );
  if (!r.rows[0]) throw notFound("Monitor");
  return mapMonitor(r.rows[0]);
}

