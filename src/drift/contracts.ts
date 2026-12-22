import type { AppContext } from "../context.ts";
import type { SchemaNode } from "../contract/schemaInference.ts";
import { decryptSetupStep, listMonitors } from "../monitors/monitorService.ts";
import type { AuthMeta, Extraction } from "../monitors/monitorInput.ts";

export interface MonitorContract {
  monitorId: number;
  name: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  requestBody: string | null;
  auth: AuthMeta | null;
  hasSetupStep: boolean;
  setupStep: {
    url: string;
    method: string;
    headers: Record<string, string>;
    extract: Extraction[];
    hasBody: boolean;
    authHeaderNames: string[];
  } | null;
  expectedStatusCodes: number[] | null;
  schemaIgnorePaths: string[];
  consumedPaths: string[];
  driftDetection: boolean;
  baseline: { status: "learning" | "active"; version: number; sampleCount: number; schema: SchemaNode | null } | null;
}

export async function listContracts(ctx: AppContext): Promise<MonitorContract[]> {
  const db = ctx.db;
  const monitors = await listMonitors(db);
  const r = await db.query<{ monitor_id: number; status: "learning" | "active"; version: number; sample_count: number; schema: SchemaNode | null }>(
    "SELECT monitor_id, status, version, sample_count, schema FROM schema_baselines WHERE status IN ('learning','active')",
  );
  const baselines = new Map(r.rows.map((b) => [Number(b.monitor_id), b]));
  return monitors.map((m) => {
    const b = baselines.get(m.id);
    return {
      monitorId: m.id,
      name: m.name,
      method: m.method,
      url: m.url,
      headers: m.headers,
      requestBody: m.requestBody,
      auth: m.auth,
      hasSetupStep: m.setupStep !== null,
      setupStep: describeSetup(ctx, m),
      expectedStatusCodes: m.expectedStatusCodes,
      schemaIgnorePaths: m.schemaIgnorePaths,
      consumedPaths: m.consumedPaths,
      driftDetection: m.driftDetection,
      baseline: b ? { status: b.status, version: b.version, sampleCount: b.sample_count, schema: b.schema } : null,
    };
  });
}

// Decrypted only to read the login step's shape; values are dropped.
function describeSetup(ctx: AppContext, m: Parameters<typeof decryptSetupStep>[1]): MonitorContract["setupStep"] {
  if (!m.setupStep) return null;
  let runtime;
  try {
    runtime = decryptSetupStep(ctx, m);
  } catch {
    return null;
  }
  if (!runtime) return null;
  return {
    url: runtime.url,
    method: runtime.method,
    headers: runtime.headers,
    extract: runtime.extract,
    hasBody: runtime.body !== null,
    authHeaderNames: Object.keys(runtime.authHeaders),
  };
}
