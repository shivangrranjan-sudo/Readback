/**
 * What a contract lockfile needs from this server: for every monitor, how it
 * calls the API and the response shape it has learned (the active baseline).
 *
 * Used by `readback lock pull`, so a project can start its lockfile from
 * days of real observations instead of a handful of fresh samples.
 * Secrets are never included: auth and setup steps are described, not returned.
 */
import type { Queryable } from "../db/database.ts";
import type { SchemaNode } from "../contract/schemaInference.ts";
import { listMonitors } from "../monitors/monitorService.ts";
import type { AuthMeta } from "../monitors/monitorInput.ts";

export interface MonitorContract {
  monitorId: number;
  name: string;
  method: string;
  url: string;
  /** Non-secret headers only (credential headers can't be stored as plain headers). */
  headers: Record<string, string>;
  requestBody: string | null;
  /** Which kind of credential the monitor sends, if any (never the value). */
  auth: AuthMeta | null;
  /** A login step runs before the request; the lockfile can't reproduce that yet. */
  hasSetupStep: boolean;
  expectedStatusCodes: number[] | null;
  schemaIgnorePaths: string[];
  consumedPaths: string[];
  driftDetection: boolean;
  baseline: { status: "learning" | "active"; version: number; sampleCount: number; schema: SchemaNode | null } | null;
}

export async function listContracts(db: Queryable): Promise<MonitorContract[]> {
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
      expectedStatusCodes: m.expectedStatusCodes,
      schemaIgnorePaths: m.schemaIgnorePaths,
      consumedPaths: m.consumedPaths,
      driftDetection: m.driftDetection,
      baseline: b ? { status: b.status, version: b.version, sampleCount: b.sample_count, schema: b.schema } : null,
    };
  });
}
