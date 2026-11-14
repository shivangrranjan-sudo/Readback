import { createHash } from "node:crypto";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/database.ts";
import { AppError } from "../lib/errors.ts";
import { AnalysisUnavailableError, groundAnalysis, type GroundingReport, type IncidentAnalysis } from "./analysis.ts";
import { buildIncidentEvidence } from "./evidence.ts";

export interface StoredAnalysis {
  id: number;
  incidentId: number;
  model: string;
  analysis: IncidentAnalysis;
  grounding: GroundingReport;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: Date;
  reused?: boolean;
}

const COLUMNS = `id, incident_id AS "incidentId", model, analysis, grounding, input_tokens AS "inputTokens",
  output_tokens AS "outputTokens", created_at AS "createdAt"`;

export async function latestAnalysis(db: Queryable, incidentId: number): Promise<StoredAnalysis | null> {
  const r = await db.query<StoredAnalysis>(
    `SELECT ${COLUMNS} FROM incident_analyses WHERE incident_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [incidentId],
  );
  return r.rows[0] ?? null;
}

/**
 * Generate (or reuse) an analysis for an incident. If the evidence is
 * byte-identical to the last analysed evidence, the stored analysis is
 * returned without another model call.
 */
export async function analyzeIncident(ctx: AppContext, incidentId: number, opts: { force?: boolean } = {}): Promise<StoredAnalysis> {
  if (!ctx.analyzer) {
    throw new AppError(503, "ai_disabled", "AI incident analysis is disabled. Set AI_ANALYSIS_ENABLED=true and configure ANTHROPIC_API_KEY.");
  }
  const evidence = await buildIncidentEvidence(ctx.db, incidentId);
  const evidenceHash = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");

  if (!opts.force) {
    const prev = await ctx.db.query<StoredAnalysis>(
      `SELECT ${COLUMNS} FROM incident_analyses WHERE incident_id = $1 AND evidence_hash = $2 ORDER BY id DESC LIMIT 1`,
      [incidentId, evidenceHash],
    );
    if (prev.rows[0]) return { ...prev.rows[0], reused: true };
  }

  let result;
  try {
    result = await ctx.analyzer.analyze(evidence);
  } catch (err) {
    if (err instanceof AnalysisUnavailableError) throw new AppError(502, "ai_unavailable", err.message);
    throw err;
  }
  const { accepted, report } = groundAnalysis(result.analysis, evidence);
  if (!report.grounded) ctx.logger.warn("AI analysis had ungrounded claims removed", { incidentId, violations: report.violations.length });

  const r = await ctx.db.query<StoredAnalysis>(
    `INSERT INTO incident_analyses (incident_id, model, evidence_hash, analysis, grounding, input_tokens, output_tokens)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7) RETURNING ${COLUMNS}`,
    [incidentId, result.model, evidenceHash, JSON.stringify(accepted), JSON.stringify(report), result.usage?.inputTokens ?? null, result.usage?.outputTokens ?? null],
  );
  return r.rows[0]!;
}
