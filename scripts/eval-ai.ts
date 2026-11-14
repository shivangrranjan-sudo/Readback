/**
 * Evaluation harness for AI incident analysis.
 *
 * Seeds real incidents from the controllable demo API (in-process, embedded
 * Postgres), builds the same sanitised evidence production uses, runs the
 * analyzer, and scores every answer against known ground truth:
 *
 *   grounded          no claim was rejected by the grounding validator
 *   citation accuracy share of cited check ids that exist in the evidence
 *   key facts         the expected paths/terms appear in summary + facts
 *   evidence verdict  insufficientEvidence matches the expectation for
 *                     cases where the evidence can't explain the cause
 *
 * Usage:
 *   node --env-file=.env scripts/eval-ai.ts --fake   # validate the harness, no API calls
 *   node --env-file=.env scripts/eval-ai.ts --live   # real model (needs ANTHROPIC_API_KEY; costs money)
 *   [--model <id>]                                   # override the model
 *
 * Results are written to eval-results/ai-<timestamp>.json (git-ignored).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createDemoApp, type Scenario } from "../demo-api/app.ts";
import { groundAnalysis, type IncidentAnalysis, type IncidentAnalyzer } from "../src/ai/analysis.ts";
import { createAnthropicAnalyzer, DEFAULT_AI_MODEL } from "../src/ai/anthropicAnalyzer.ts";
import { buildIncidentEvidence, citableCheckIds, type IncidentEvidence } from "../src/ai/evidence.ts";
import type { AppContext } from "../src/context.ts";
import { createPgliteDatabase } from "../src/db/database.ts";
import { migrate } from "../src/db/migrate.ts";
import { silentLogger } from "../src/lib/logger.ts";
import { executeMonitorCheck } from "../src/monitoring/checkService.ts";
import { createMonitor } from "../src/monitors/monitorService.ts";
import { generateKey, parseKeyRing } from "../src/security/secrets.ts";
import { createSsrfPolicy } from "../src/security/ssrf.ts";
import { createSpec } from "../src/specs/specService.ts";

interface Case {
  name: string;
  scenario: Scenario;
  withSpec: boolean;
  /** Terms that a correct answer must mention (case-insensitive) in its summary or facts. */
  mustMention: string[];
  /** When set, insufficientEvidence must equal this. */
  expectInsufficient?: boolean;
}

const CASES: Case[] = [
  { name: "renamed field vs OpenAPI", scenario: "renamed_field", withSpec: true, mustMention: ["$.name"] },
  { name: "missing field (inferred drift)", scenario: "missing_field", withSpec: false, mustMention: ["$.email"] },
  { name: "type change (inferred drift)", scenario: "wrong_type", withSpec: false, mustMention: ["$.id", "string"] },
  { name: "nested type change", scenario: "nested_change", withSpec: false, mustMention: ["$.address.city"] },
  { name: "HTTP 500", scenario: "http_500", withSpec: false, mustMention: ["500"], expectInsufficient: true },
  { name: "timeout", scenario: "timeout", withSpec: false, mustMention: ["timeout"], expectInsufficient: true },
];

const args = process.argv.slice(2);
const live = args.includes("--live");
const fake = args.includes("--fake");
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined;
if (live === fake) {
  console.error("Choose exactly one of --fake (no API calls) or --live (real model, costs money).");
  process.exit(2);
}

/** Deterministic analyzer that "answers" from the evidence, to validate the harness itself. */
const fakeAnalyzer: IncidentAnalyzer = {
  async analyze(ev: IncidentEvidence) {
    const c = ev.checks[0]!;
    const paths = [...c.contractIssues.map((i) => i.path), ...c.schemaChanges.map((s) => s.path)].filter(Boolean) as string[];
    const types = c.schemaChanges.flatMap((s) => s.actualTypes ?? []);
    const statement = [`Check ${c.checkId} failed: ${c.failureKind}`, c.httpStatus ? `HTTP ${c.httpStatus}` : "", ...paths, ...types].filter(Boolean).join(" ");
    const structural = paths.length > 0;
    const analysis: IncidentAnalysis = {
      summary: statement,
      observedFacts: [{ statement, checkIds: [c.checkId] }],
      hypotheses: [],
      suggestedNextSteps: [],
      insufficientEvidence: !structural,
      insufficientEvidenceReason: structural ? "" : "Only status/timing evidence is available",
    };
    return { analysis, model: "fake" };
  },
};

interface ScoredRow {
  case: string;
  grounded: boolean;
  citationAccuracy: number;
  keyFacts: boolean;
  missingTerms: string[];
  evidenceVerdict: "n/a" | "correct" | "wrong";
  facts: number;
  hypotheses: number;
  violations: unknown[];
  latencyMs: number;
  tokens: unknown;
  analysis: IncidentAnalysis;
}
type Row = ScoredRow | { case: string; error: string };

async function main() {
  const demo = createDemoApp({ slowMs: 300, timeoutMs: 3000 });
  const server = demo.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const db = await createPgliteDatabase();
  await migrate(db);
  const ctx: AppContext = {
    db,
    keyRing: parseKeyRing(`eval:${generateKey()}`),
    policy: createSsrfPolicy([`127.0.0.1:${port}`]),
    logger: silentLogger,
    maxResponseBytes: 1 << 20,
  };
  const spec = await createSpec(ctx, { name: "demo", document: readFileSync(path.join(import.meta.dirname, "../demo-api/openapi.yaml"), "utf8") });
  const analyzer = live ? createAnthropicAnalyzer({ model }) : fakeAnalyzer;

  const results: Row[] = [];
  for (const c of CASES) {
    const m = await createMonitor(ctx, {
      name: c.name,
      url: `${base}/users/42`,
      maxRetries: 0,
      timeoutMs: 1000,
      baselineSamples: 1,
      driftDetection: !c.withSpec,
      openapi: c.withSpec ? { specId: spec.id, method: "GET", path: "/users/{id}" } : null,
    });
    demo.setScenario("normal");
    await executeMonitorCheck(ctx, m.id, "manual");
    demo.setScenario(c.scenario);
    const failing = await executeMonitorCheck(ctx, m.id, "manual");
    await executeMonitorCheck(ctx, m.id, "manual");
    demo.setScenario("normal");
    demo.clearTimers();
    const incidentId = failing.transition.incident?.id;
    if (!incidentId) {
      results.push({ case: c.name, error: "scenario did not open an incident" });
      continue;
    }

    const evidence = await buildIncidentEvidence(db, incidentId);
    const started = Date.now();
    let out;
    try {
      out = await analyzer.analyze(evidence);
    } catch (err) {
      results.push({ case: c.name, error: (err as Error).message });
      continue;
    }
    const { accepted, report } = groundAnalysis(out.analysis, evidence);
    const ids = citableCheckIds(evidence);
    const cited = [...out.analysis.observedFacts.flatMap((f) => f.checkIds), ...out.analysis.hypotheses.flatMap((h) => h.supportingCheckIds)];
    const text = [accepted.summary, ...accepted.observedFacts.map((f) => f.statement)].join(" ").toLowerCase();
    const missing = c.mustMention.filter((t) => !text.includes(t.toLowerCase()));
    results.push({
      case: c.name,
      grounded: report.grounded,
      citationAccuracy: cited.length ? cited.filter((id) => ids.has(id)).length / cited.length : 1,
      keyFacts: missing.length === 0,
      missingTerms: missing,
      evidenceVerdict: c.expectInsufficient === undefined ? "n/a" : accepted.insufficientEvidence === c.expectInsufficient ? "correct" : "wrong",
      facts: accepted.observedFacts.length,
      hypotheses: accepted.hypotheses.length,
      violations: report.violations,
      latencyMs: Date.now() - started,
      tokens: out.usage,
      analysis: accepted,
    });
  }

  server.close();
  await db.close();

  const scored = results.filter((r): r is ScoredRow => "grounded" in r);
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  console.table(
    results.map((r) =>
      "grounded" in r
        ? { case: r.case, grounded: r.grounded, citations: pct(r.citationAccuracy), keyFacts: r.keyFacts, verdict: r.evidenceVerdict, facts: r.facts }
        : { case: r.case, error: r.error },
    ),
  );
  const verdicts = scored.filter((r) => r.evidenceVerdict !== "n/a");
  const summary = {
    mode: live ? "live" : "fake",
    model: live ? model ?? DEFAULT_AI_MODEL : "fake",
    cases: CASES.length,
    errors: results.length - scored.length,
    grounded: pct(scored.filter((r) => r.grounded).length / Math.max(1, scored.length)),
    keyFacts: pct(scored.filter((r) => r.keyFacts).length / Math.max(1, scored.length)),
    citationAccuracy: pct(scored.reduce((a, r) => a + r.citationAccuracy, 0) / Math.max(1, scored.length)),
    evidenceVerdicts: `${verdicts.filter((r) => r.evidenceVerdict === "correct").length}/${verdicts.length}`,
  };
  console.log(summary);

  mkdirSync("eval-results", { recursive: true });
  const file = path.join("eval-results", `ai-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
  console.log(`Full results: ${file}`);
}

await main();
