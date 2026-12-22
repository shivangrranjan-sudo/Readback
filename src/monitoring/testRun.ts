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

  let requestBody = saved?.requestBody ?? null;
  let isJson = requestBody !== null && /^application\/json\b/i.test(saved?.headers["content-type"] ?? "");
  if (input.body !== undefined) ({ body: requestBody, isJson } = bodyOf(input.body));
  const headers = prepareHeaders(input.headers ?? saved?.headers ?? {}, isJson);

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
  outcome.diagnosis = await diagnoseOutcome(ctx, { id: saved?.id ?? 0, url }, outcome);
  return outcome;
}
