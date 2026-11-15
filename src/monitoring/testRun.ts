/**
 * "Test before save": run a monitor configuration once and return the result
 * without storing anything. No check row, no incident, no baseline learning,
 * no notifications — it only answers "would this configuration work?".
 *
 * When `monitorId` is given, fields that are not supplied fall back to the
 * saved monitor. That is what makes "edit, then test" work for secrets: the
 * dashboard never holds the stored credentials, so it sends only what the
 * user changed and the server fills in the rest (in memory only).
 */
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { badRequest } from "../lib/errors.ts";
import { getCurrentBaseline } from "../drift/baselineService.ts";
import { MONITOR_DEFAULTS, authHeadersOf, monitorPatchSchema, serialiseBody } from "../monitors/monitorInput.ts";
import {
  checkDestination,
  decryptAuthHeaders,
  decryptSetupStep,
  getMonitor,
  prepareHeaders,
  validateOpenapiTarget,
} from "../monitors/monitorService.ts";
import { loadValidator } from "../specs/specService.ts";
import { runCheck, type CheckOutcome } from "./checkRunner.ts";
import { diagnoseOutcome } from "./checkService.ts";
import type { SetupStepRuntime } from "./setupStep.ts";

export const monitorTestSchema = monitorPatchSchema.extend({
  /** Saved monitor to take unspecified fields (including stored secrets) from. */
  monitorId: z.number().int().positive().optional(),
});
export type MonitorTestInput = z.infer<typeof monitorTestSchema>;

const bodyOf = (value: unknown) => {
  try {
    return serialiseBody(value);
  } catch (err) {
    throw badRequest((err as Error).message);
  }
};

export async function testMonitorConfig(ctx: AppContext, input: MonitorTestInput): Promise<CheckOutcome> {
  const saved = input.monitorId !== undefined ? await getMonitor(ctx.db, input.monitorId) : null;
  const rawUrl = input.url ?? saved?.url;
  if (!rawUrl) throw badRequest("url is required");
  const url = await checkDestination(ctx, rawUrl);

  // Request body + headers, with the same content-type rule as saving.
  let requestBody = saved?.requestBody ?? null;
  let isJson = requestBody !== null && /^application\/json\b/i.test(saved?.headers["content-type"] ?? "");
  if (input.body !== undefined) ({ body: requestBody, isJson } = bodyOf(input.body));
  const headers = prepareHeaders(input.headers ?? saved?.headers ?? {}, isJson);

  // Credentials: supplied > stored > none.
  let authHeaders: Record<string, string> = {};
  if (input.auth !== undefined) authHeaders = input.auth ? authHeadersOf(input.auth) : {};
  else if (saved) authHeaders = decryptAuthHeaders(ctx, saved);

  let setupStep: SetupStepRuntime | null = null;
  if (input.setupStep !== undefined) {
    if (input.setupStep) {
      const s = input.setupStep;
      const setupBody = bodyOf(s.body);
      setupStep = {
        url: await checkDestination(ctx, s.url),
        method: s.method,
        headers: prepareHeaders(s.headers, setupBody.isJson),
        extract: s.extract,
        body: setupBody.body,
        authHeaders: s.auth ? authHeadersOf(s.auth) : {},
      };
    }
  } else if (saved) {
    setupStep = decryptSetupStep(ctx, saved);
  }

  const openapi = input.openapi !== undefined ? input.openapi : (saved?.openapi ?? null);
  let validator = null;
  if (openapi) {
    await validateOpenapiTarget(ctx.db, openapi);
    validator = await loadValidator(ctx.db, openapi);
  }

  // For a saved monitor, compare against its accepted baseline so the test
  // shows the same drift a real check would. A new monitor has none yet.
  const driftDetection = input.driftDetection ?? saved?.driftDetection ?? MONITOR_DEFAULTS.driftDetection;
  const baseline = saved && driftDetection ? await getCurrentBaseline(ctx.db, saved.id) : null;

  const outcome = await runCheck(
    {
      url,
      method: input.method ?? saved?.method ?? MONITOR_DEFAULTS.method,
      headers,
      requestBody,
      timeoutMs: input.timeoutMs ?? saved?.timeoutMs ?? MONITOR_DEFAULTS.timeoutMs,
      followRedirects: input.followRedirects ?? saved?.followRedirects ?? MONITOR_DEFAULTS.followRedirects,
      // One attempt: a test should report what happened, not wait through retries.
      maxRetries: 0,
      expectedStatusCodes: input.expectedStatusCodes !== undefined ? input.expectedStatusCodes : (saved?.expectedStatusCodes ?? null),
      assertions: input.assertions ?? saved?.assertions ?? [],
      driftDetection,
      schemaIgnorePaths: input.schemaIgnorePaths ?? saved?.schemaIgnorePaths ?? [],
      consumedPaths: input.consumedPaths ?? saved?.consumedPaths ?? [],
    },
    {
      policy: ctx.policy,
      maxResponseBytes: ctx.maxResponseBytes,
      authHeaders,
      setupStep,
      validator,
      activeBaseline: baseline?.status === "active" ? baseline.schema : null,
      latencyBaseline: null,
      request: ctx.httpRequest,
    },
  );
  // Same "is it me or them?" verdict a real check gets (no history: test runs aren't stored).
  outcome.diagnosis = await diagnoseOutcome(ctx, { id: saved?.id ?? 0, url }, outcome);
  return outcome;
}
