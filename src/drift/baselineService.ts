/**
 * Persistence for inferred schema baselines and the drift events found
 * against them.
 *
 * Baseline lifecycle (per monitor, versioned):
 *
 *   learning ──(N healthy samples merged)──▶ active ──(drift accepted / reset)──▶ superseded
 *
 * - While learning, each healthy response's schema is merged in. No drift is
 *   reported yet.
 * - Once active, the baseline is frozen. Differences are recorded as
 *   schema_drifts rows, deduplicated by (baseline, fingerprint).
 * - Accepting a drift creates a NEW active baseline version (old ∪ observed)
 *   and supersedes the old one, so history shows exactly when and why the
 *   expected contract changed.
 */
import type { Queryable } from "../db/database.ts";
import type { AppContext } from "../context.ts";
import {
  fingerprintChanges,
  hasBreaking,
  mergeSchemas,
  type SchemaChange,
  type SchemaNode,
} from "../contract/schemaInference.ts";
import { conflict, notFound } from "../lib/errors.ts";

export interface Baseline {
  id: number;
  monitorId: number;
  version: number;
  status: "learning" | "active" | "superseded";
  schema: SchemaNode | null;
  sampleCount: number;
  origin: "learned" | "accepted_drift" | "reset";
  sourceDriftId: number | null;
  createdAt: Date;
  activatedAt: Date | null;
  supersededAt: Date | null;
}

interface BaselineRow {
  id: number;
  monitor_id: number;
  version: number;
  status: Baseline["status"];
  schema: SchemaNode | null;
  sample_count: number;
  origin: Baseline["origin"];
  source_drift_id: number | null;
  created_at: Date;
  activated_at: Date | null;
  superseded_at: Date | null;
}

const mapBaseline = (r: BaselineRow): Baseline => ({
  id: r.id,
  monitorId: r.monitor_id,
  version: r.version,
  status: r.status,
  schema: r.schema,
  sampleCount: r.sample_count,
  origin: r.origin,
  sourceDriftId: r.source_drift_id,
  createdAt: r.created_at,
  activatedAt: r.activated_at,
  supersededAt: r.superseded_at,
});

export async function getCurrentBaseline(db: Queryable, monitorId: number): Promise<Baseline | null> {
  const r = await db.query<BaselineRow>(
    "SELECT * FROM schema_baselines WHERE monitor_id = $1 AND status IN ('learning','active')",
    [monitorId],
  );
  return r.rows[0] ? mapBaseline(r.rows[0]) : null;
}

export async function listBaselines(db: Queryable, monitorId: number): Promise<Baseline[]> {
  const r = await db.query<BaselineRow>("SELECT * FROM schema_baselines WHERE monitor_id = $1 ORDER BY version DESC", [monitorId]);
  return r.rows.map(mapBaseline);
}

/** Feed a healthy observation into a learning baseline (creating one if needed). */
export async function learnFromObservation(
  tx: Queryable,
  monitorId: number,
  observed: SchemaNode,
  requiredSamples: number,
): Promise<Baseline> {
  const current = await getCurrentBaseline(tx, monitorId);
  if (current?.status === "active") return current;

  if (!current) {
    const version = await nextVersion(tx, monitorId);
    const active = requiredSamples <= 1;
    const r = await tx.query<BaselineRow>(
      `INSERT INTO schema_baselines (monitor_id, version, status, schema, sample_count, origin, activated_at)
       VALUES ($1, $2, $3, $4::jsonb, 1, 'learned', ${active ? "now()" : "NULL"}) RETURNING *`,
      [monitorId, version, active ? "active" : "learning", JSON.stringify(observed)],
    );
    return mapBaseline(r.rows[0]!);
  }

  const merged = current.schema ? mergeSchemas(current.schema, observed) : observed;
  const samples = current.sampleCount + 1;
  const activate = samples >= requiredSamples;
  const r = await tx.query<BaselineRow>(
    `UPDATE schema_baselines
        SET schema = $2::jsonb, sample_count = $3, status = $4,
            activated_at = CASE WHEN $4 = 'active' THEN now() ELSE activated_at END
      WHERE id = $1 RETURNING *`,
    [current.id, JSON.stringify(merged), samples, activate ? "active" : "learning"],
  );
  return mapBaseline(r.rows[0]!);
}

async function nextVersion(tx: Queryable, monitorId: number): Promise<number> {
  const r = await tx.query<{ v: number }>(
    "SELECT COALESCE(MAX(version), 0) + 1 AS v FROM schema_baselines WHERE monitor_id = $1",
    [monitorId],
  );
  return r.rows[0]!.v;
}

export interface SchemaDrift {
  id: number;
  monitorId: number;
  baselineId: number;
  fingerprint: string;
  severity: "breaking" | "non_breaking";
  changes: SchemaChange[];
  observedSchema: SchemaNode;
  status: "open" | "accepted" | "superseded";
  occurrences: number;
  firstCheckId: number | null;
  lastCheckId: number | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  acceptedAt: Date | null;
}

interface DriftRow {
  id: number;
  monitor_id: number;
  baseline_id: number;
  fingerprint: string;
  severity: SchemaDrift["severity"];
  changes: SchemaChange[];
  observed_schema: SchemaNode;
  status: SchemaDrift["status"];
  occurrences: number;
  first_check_id: number | null;
  last_check_id: number | null;
  first_seen_at: Date;
  last_seen_at: Date;
  accepted_at: Date | null;
}

const mapDrift = (r: DriftRow): SchemaDrift => ({
  id: r.id,
  monitorId: r.monitor_id,
  baselineId: r.baseline_id,
  fingerprint: r.fingerprint,
  severity: r.severity,
  changes: r.changes,
  observedSchema: r.observed_schema,
  status: r.status,
  occurrences: r.occurrences,
  firstCheckId: r.first_check_id,
  lastCheckId: r.last_check_id,
  firstSeenAt: r.first_seen_at,
  lastSeenAt: r.last_seen_at,
  acceptedAt: r.accepted_at,
});

/** Record (or bump) a drift event. Identical change sets against the same baseline share one row. */
export async function recordDrift(
  tx: Queryable,
  args: { monitorId: number; baselineId: number; checkId: number; changes: SchemaChange[]; observed: SchemaNode },
): Promise<SchemaDrift> {
  const r = await tx.query<DriftRow>(
    `INSERT INTO schema_drifts (monitor_id, baseline_id, fingerprint, severity, changes, observed_schema, first_check_id, last_check_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $7)
     ON CONFLICT (baseline_id, fingerprint) DO UPDATE
       SET occurrences = schema_drifts.occurrences + 1,
           last_check_id = EXCLUDED.last_check_id,
           last_seen_at = now(),
           observed_schema = EXCLUDED.observed_schema
     RETURNING *`,
    [
      args.monitorId,
      args.baselineId,
      fingerprintChanges(args.changes),
      hasBreaking(args.changes) ? "breaking" : "non_breaking",
      JSON.stringify(args.changes),
      JSON.stringify(args.observed),
      args.checkId,
    ],
  );
  return mapDrift(r.rows[0]!);
}

export async function listDrifts(db: Queryable, monitorId: number, status?: string): Promise<SchemaDrift[]> {
  const r = await db.query<DriftRow>(
    `SELECT * FROM schema_drifts WHERE monitor_id = $1 ${status ? "AND status = $2" : ""} ORDER BY last_seen_at DESC LIMIT 200`,
    status ? [monitorId, status] : [monitorId],
  );
  return r.rows.map(mapDrift);
}

export async function getDrift(db: Queryable, id: number): Promise<SchemaDrift> {
  const r = await db.query<DriftRow>("SELECT * FROM schema_drifts WHERE id = $1", [id]);
  if (!r.rows[0]) throw notFound("Schema drift");
  return mapDrift(r.rows[0]);
}

/**
 * Accept a drift as the new expected contract: merge the observed schema into
 * the baseline and publish it as a new active version.
 */
export async function acceptDrift(ctx: AppContext, driftId: number): Promise<{ drift: SchemaDrift; baseline: Baseline }> {
  return ctx.db.transaction(async (tx) => {
    const d = await tx.query<DriftRow>("SELECT * FROM schema_drifts WHERE id = $1 FOR UPDATE", [driftId]);
    if (!d.rows[0]) throw notFound("Schema drift");
    const drift = mapDrift(d.rows[0]);
    if (drift.status !== "open") throw conflict(`Drift is already ${drift.status}`);

    // Lock the monitor row to serialise with concurrent checks for this monitor.
    await tx.query("SELECT id FROM monitors WHERE id = $1 FOR UPDATE", [drift.monitorId]);
    const current = await getCurrentBaseline(tx, drift.monitorId);
    if (!current || current.id !== drift.baselineId) {
      throw conflict("This drift was detected against a baseline that is no longer current");
    }

    await tx.query("UPDATE schema_baselines SET status = 'superseded', superseded_at = now() WHERE id = $1", [current.id]);
    // Merging unions types and intersects "required", so an accepted removal
    // makes that property optional and an accepted type change widens the
    // type — the new baseline tolerates both old and new shapes.
    const merged = mergeSchemas(current.schema ?? drift.observedSchema, drift.observedSchema);
    const version = await nextVersion(tx, drift.monitorId);
    const b = await tx.query<BaselineRow>(
      `INSERT INTO schema_baselines (monitor_id, version, status, schema, sample_count, origin, source_drift_id, activated_at)
       VALUES ($1, $2, 'active', $3::jsonb, $4, 'accepted_drift', $5, now()) RETURNING *`,
      [drift.monitorId, version, JSON.stringify(merged), current.sampleCount + 1, drift.id],
    );
    await tx.query("UPDATE schema_drifts SET status = 'accepted', accepted_at = now() WHERE id = $1", [drift.id]);
    // Other open drifts against the old baseline are now moot.
    await tx.query(
      "UPDATE schema_drifts SET status = 'superseded' WHERE baseline_id = $1 AND status = 'open' AND id <> $2",
      [current.id, drift.id],
    );
    ctx.logger.info("schema drift accepted", { driftId, monitorId: drift.monitorId, newBaselineVersion: version });
    return { drift: { ...drift, status: "accepted" as const }, baseline: mapBaseline(b.rows[0]!) };
  });
}

/** Discard the current baseline and start learning again from the next healthy responses. */
export async function resetBaseline(ctx: AppContext, monitorId: number): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const m = await tx.query("SELECT id FROM monitors WHERE id = $1 FOR UPDATE", [monitorId]);
    if (m.rowCount === 0) throw notFound("Monitor");
    await tx.query(
      "UPDATE schema_baselines SET status = 'superseded', superseded_at = now() WHERE monitor_id = $1 AND status IN ('learning','active')",
      [monitorId],
    );
    await tx.query("UPDATE schema_drifts SET status = 'superseded' WHERE monitor_id = $1 AND status = 'open'", [monitorId]);
  });
}
