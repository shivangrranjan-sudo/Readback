/**
 * Monitors as code: export every monitor's configuration to a document
 * (YAML or JSON) that can be kept in git and imported into another
 * Readback — or back into this one after editing.
 *
 * Rules:
 *  - Secrets never leave: `auth` and `setupStep` are NOT exported. The
 *    document lists which monitors had them (`omittedSecrets`) so they can
 *    be re-entered. On import, a monitor that already exists keeps its
 *    stored secrets unless the document supplies new ones.
 *  - OpenAPI targets are exported by spec NAME, because numeric ids differ
 *    between installations. Import resolves the name to the newest spec.
 *  - Import validates the WHOLE document before changing anything, and
 *    `dryRun` reports what would happen without doing it.
 *  - Monitors are matched by name: an existing name is updated, a new name
 *    is created. Nothing is ever deleted by an import.
 */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { AppError, badRequest } from "../lib/errors.ts";
import { monitorCreateSchema, type MonitorCreate } from "./monitorInput.ts";
import { checkDestination, createMonitor, listMonitors, updateMonitor, validateOpenapiTarget, type Monitor } from "./monitorService.ts";

export const EXPORT_VERSION = 1;
const MAX_IMPORT = 500;

const portableMonitorSchema = monitorCreateSchema.omit({ openapi: true }).extend({
  openapi: z
    .object({ spec: z.string().min(1).max(200), method: z.string().min(1).max(10), path: z.string().min(1).max(2048) })
    .strict()
    .nullable()
    .optional(),
});
type PortableMonitor = z.infer<typeof portableMonitorSchema>;

const documentSchema = z.object({
  version: z.literal(EXPORT_VERSION),
  exportedAt: z.string().optional(),
  monitors: z.array(z.unknown()).max(MAX_IMPORT, `At most ${MAX_IMPORT} monitors per import`),
  omittedSecrets: z.unknown().optional(),
});

function portable(m: Monitor, specNames: Map<number, string>): PortableMonitor {
  let body: unknown = m.requestBody;
  if (m.requestBody !== null && /^application\/json\b/i.test(m.headers["content-type"] ?? "")) {
    try {
      body = JSON.parse(m.requestBody);
    } catch {
      /* keep the raw string */
    }
  }
  return {
    name: m.name,
    url: m.url,
    method: m.method as PortableMonitor["method"],
    headers: m.headers,
    body,
    assertions: m.assertions,
    expectedStatusCodes: m.expectedStatusCodes,
    openapi: m.openapi ? { spec: specNames.get(m.openapi.specId) ?? `#${m.openapi.specId}`, method: m.openapi.method, path: m.openapi.path } : null,
    driftDetection: m.driftDetection,
    schemaIgnorePaths: m.schemaIgnorePaths,
    consumedPaths: m.consumedPaths,
    baselineSamples: m.baselineSamples,
    intervalSeconds: m.intervalSeconds,
    timeoutMs: m.timeoutMs,
    followRedirects: m.followRedirects,
    maxRetries: m.maxRetries,
    failureThreshold: m.failureThreshold,
    recoveryThreshold: m.recoveryThreshold,
    enabled: m.enabled,
  };
}

export async function exportMonitors(ctx: AppContext) {
  const monitors = await listMonitors(ctx.db);
  const specs = await ctx.db.query<{ id: number; name: string }>("SELECT id, name FROM openapi_specs");
  const specNames = new Map(specs.rows.map((s) => [s.id, s.name]));
  return {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    monitors: monitors.map((m) => portable(m, specNames)),
    // Informational: what must be re-entered by hand after importing elsewhere.
    omittedSecrets: monitors
      .filter((m) => m.auth || m.setupStep)
      .map((m) => ({ monitor: m.name, ...(m.auth ? { auth: m.auth.type } : {}), ...(m.setupStep ? { setupStep: true } : {}) })),
  };
}

export const exportAsYaml = (doc: Awaited<ReturnType<typeof exportMonitors>>) =>
  `# Readback monitors. Secrets (auth, setup steps) are never exported.\n${stringifyYaml(doc, { lineWidth: 0 })}`;

export interface ImportResult {
  dryRun: boolean;
  created: string[];
  updated: string[];
  /** Per-monitor problems. When non-empty, nothing was changed. */
  errors: { monitor: string; problems: string[] }[];
}

function parseDocument(input: string | Record<string, unknown>): unknown {
  if (typeof input !== "string") return input;
  try {
    return input.trimStart().startsWith("{") ? JSON.parse(input) : parseYaml(input, { maxAliasCount: 100 });
  } catch (err) {
    throw badRequest(`Could not parse the document: ${(err as Error).message}`);
  }
}

export async function importMonitors(
  ctx: AppContext,
  input: { document: string | Record<string, unknown>; dryRun?: boolean },
): Promise<ImportResult> {
  const top = documentSchema.safeParse(parseDocument(input.document));
  if (!top.success) {
    throw badRequest("Not a Readback monitor export", top.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }

  const specs = await ctx.db.query<{ id: number; name: string }>("SELECT id, name FROM openapi_specs ORDER BY id");
  const specIds = new Map(specs.rows.map((s) => [s.name, s.id])); // later (newer) ids win
  const existing = new Map<string, number[]>();
  for (const m of await listMonitors(ctx.db)) existing.set(m.name, [...(existing.get(m.name) ?? []), m.id]);

  const result: ImportResult = { dryRun: input.dryRun ?? false, created: [], updated: [], errors: [] };
  const plan: { name: string; config: MonitorCreate; targetId: number | null }[] = [];
  const seen = new Set<string>();

  top.data.monitors.forEach((raw, index) => {
    const label = typeof (raw as { name?: unknown })?.name === "string" ? (raw as { name: string }).name : `monitors[${index}]`;
    const parsed = portableMonitorSchema.safeParse(raw);
    if (!parsed.success) {
      result.errors.push({ monitor: label, problems: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)) });
      return;
    }
    const { openapi, ...rest } = parsed.data;
    const problems: string[] = [];
    if (seen.has(rest.name)) problems.push("appears more than once in the document");
    seen.add(rest.name);
    const matches = existing.get(rest.name) ?? [];
    if (matches.length > 1) problems.push(`${matches.length} existing monitors share this name; rename them so the import knows which to update`);

    const config: MonitorCreate = { ...rest };
    if (openapi !== undefined) {
      if (openapi === null) config.openapi = null;
      else {
        const specId = specIds.get(openapi.spec);
        if (specId === undefined) problems.push(`OpenAPI spec "${openapi.spec}" does not exist here; upload it first`);
        else config.openapi = { specId, method: openapi.method.toUpperCase(), path: openapi.path };
      }
    }
    if (problems.length) result.errors.push({ monitor: label, problems });
    else plan.push({ name: rest.name, config, targetId: matches[0] ?? null });
  });

  if (result.errors.length > 0) return result;

  // Deeper checks that need the network or database (destination policy,
  // operation exists in the spec) — done for every monitor BEFORE any write,
  // and in dry runs too, so a dry run predicts the real outcome.
  await Promise.all(
    plan.map(async (item) => {
      try {
        await checkDestination(ctx, item.config.url);
        if (item.config.setupStep) await checkDestination(ctx, item.config.setupStep.url);
        if (item.config.openapi) await validateOpenapiTarget(ctx.db, item.config.openapi);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        result.errors.push({ monitor: item.name, problems: [err.message] });
      }
    }),
  );
  if (result.errors.length > 0) return result;

  for (const item of plan) {
    if (!result.dryRun) {
      try {
        if (item.targetId !== null) await updateMonitor(ctx, item.targetId, item.config);
        else await createMonitor(ctx, item.config);
      } catch (err) {
        // Deeper validation (destination policy, operation exists in spec).
        if (!(err instanceof AppError)) throw err;
        result.errors.push({ monitor: item.name, problems: [err.message] });
        continue;
      }
    }
    (item.targetId !== null ? result.updated : result.created).push(item.name);
  }
  return result;
}
