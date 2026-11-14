/**
 * AI-assisted incident analysis: schema, grounding validation and the
 * analyzer interface.
 *
 * The LLM never decides anything: incident state and contract validity are
 * computed deterministically elsewhere. The model only *explains* evidence,
 * and its output is checked before it is stored:
 *  - every observed fact must cite at least one check id from the evidence;
 *  - cited ids must exist in the evidence (no invented checks);
 *  - JSON paths ("$.user.email") and HTTP status codes mentioned in a fact
 *    must appear in the evidence.
 * Facts failing a check are moved out of the accepted output and recorded as
 * grounding violations, so a reader never sees an unsupported "fact".
 */
import { z } from "zod";
import { citableCheckIds, type IncidentEvidence } from "./evidence.ts";

export const analysisSchema = z.object({
  summary: z.string().describe("Two or three sentences describing what was observed. No speculation."),
  observedFacts: z
    .array(
      z.object({
        statement: z.string().describe("A fact directly visible in the evidence."),
        checkIds: z.array(z.number().int()).describe("Ids of the checks that show this fact. At least one."),
      }),
    )
    .describe("Only facts directly supported by the evidence."),
  hypotheses: z
    .array(
      z.object({
        statement: z.string().describe("A possible explanation, phrased as a possibility."),
        confidence: z.enum(["low", "medium", "high"]),
        supportingCheckIds: z.array(z.number().int()),
      }),
    )
    .describe("Possible causes. Never state these as facts."),
  suggestedNextSteps: z.array(z.string()).describe("Concrete diagnostic steps an engineer could take."),
  insufficientEvidence: z.boolean().describe("True when the evidence cannot determine the cause."),
  insufficientEvidenceReason: z.string().describe("Why the cause cannot be determined; empty string if not applicable."),
});

export type IncidentAnalysis = z.infer<typeof analysisSchema>;

export interface GroundingReport {
  grounded: boolean;
  violations: { item: string; problem: string }[];
}

export interface AnalyzerResult {
  analysis: IncidentAnalysis;
  model: string;
  usage?: { inputTokens: number; outputTokens: number };
}

/** Anything that can turn evidence into an analysis (an LLM client, or a fake in tests). */
export interface IncidentAnalyzer {
  analyze(evidence: IncidentEvidence): Promise<AnalyzerResult>;
}

export class AnalysisUnavailableError extends Error {}

export const SYSTEM_PROMPT = `You analyse API monitoring incidents for an engineering team.

You receive JSON evidence about one incident: the monitor (method and endpoint only), the incident timeline, the checks that failed (with check ids, failure kinds, HTTP status codes, latencies, JSON paths of contract issues and schema changes), and the last healthy check before the incident.

Rules:
- observedFacts: only what the evidence directly shows. Every fact cites the ids of the checks that show it. Do not cite ids that are not in the evidence.
- hypotheses: possible explanations, each with a confidence and the checks that support it. Write them as possibilities ("may", "could"), never as facts.
- The evidence never contains response bodies, values, headers or server logs. Do not claim to know what a value was, what the server's code did, or who changed what.
- If the evidence cannot establish a cause, set insufficientEvidence to true and say why. This is a correct and useful answer, not a failure.
- suggestedNextSteps: concrete checks an engineer could run to confirm or rule out the hypotheses.
- Be concise. Mention JSON paths and HTTP status codes exactly as they appear in the evidence.`;

const PATH_RE = /\$(?:\.[A-Za-z_][\w-]*|\[(?:\d+|\*)\])+/g;
const STATUS_RE = /\b(?:HTTP|status)\s*(?:code\s*)?([1-5]\d\d)\b/gi;

/** Validate citations and claims against the evidence; return the accepted analysis and a report. */
export function groundAnalysis(analysis: IncidentAnalysis, evidence: IncidentEvidence): { accepted: IncidentAnalysis; report: GroundingReport } {
  const ids = citableCheckIds(evidence);
  const allChecks = [...evidence.checks, ...(evidence.lastHealthyCheck ? [evidence.lastHealthyCheck] : [])];
  const knownPaths = new Set<string>();
  const norm = (p: string) => p.replace(/\[\d+\]/g, "[*]");
  for (const c of allChecks) {
    for (const i of c.contractIssues) if (i.path) knownPaths.add(norm(i.path));
    for (const ch of c.schemaChanges) for (const p of [ch.path, ch.from, ch.to]) if (p) knownPaths.add(norm(p));
    for (const a of c.failedAssertions) for (const m of a.match(PATH_RE) ?? []) knownPaths.add(norm(m));
  }
  const knownStatuses = new Set(allChecks.map((c) => c.httpStatus).filter((s): s is number => s !== null));
  const isKnownPath = (p: string) => {
    const n = norm(p);
    // A mentioned path may be a parent of a known path (e.g. "$.address" when "$.address.city" changed).
    return [...knownPaths].some((k) => k === n || k.startsWith(`${n}.`) || k.startsWith(`${n}[`));
  };

  const violations: GroundingReport["violations"] = [];
  const facts = analysis.observedFacts.filter((f) => {
    const problems: string[] = [];
    if (f.checkIds.length === 0) problems.push("cites no checks");
    const unknown = f.checkIds.filter((id) => !ids.has(id));
    if (unknown.length) problems.push(`cites unknown check id(s) ${unknown.join(", ")}`);
    const badPaths = (f.statement.match(PATH_RE) ?? []).filter((p) => !isKnownPath(p));
    if (badPaths.length) problems.push(`mentions path(s) not in evidence: ${badPaths.join(", ")}`);
    const badStatuses = [...f.statement.matchAll(STATUS_RE)].map((m) => Number(m[1])).filter((s) => !knownStatuses.has(s));
    if (badStatuses.length) problems.push(`mentions HTTP status(es) not in evidence: ${badStatuses.join(", ")}`);
    if (problems.length) violations.push({ item: `fact: ${f.statement.slice(0, 160)}`, problem: problems.join("; ") });
    return problems.length === 0;
  });

  const hypotheses = analysis.hypotheses.map((h) => {
    const unknown = h.supportingCheckIds.filter((id) => !ids.has(id));
    if (unknown.length) violations.push({ item: `hypothesis: ${h.statement.slice(0, 160)}`, problem: `cites unknown check id(s) ${unknown.join(", ")}` });
    return { ...h, supportingCheckIds: h.supportingCheckIds.filter((id) => ids.has(id)) };
  });

  return {
    accepted: { ...analysis, observedFacts: facts, hypotheses },
    report: { grounded: violations.length === 0, violations },
  };
}
