import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnalysisUnavailableError, groundAnalysis, type IncidentAnalysis, type IncidentAnalyzer } from "../src/ai/analysis.ts";
import { createAnthropicAnalyzer } from "../src/ai/anthropicAnalyzer.ts";
import { buildIncidentEvidence, type IncidentEvidence } from "../src/ai/evidence.ts";
import { startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;

/** Open an incident on a monitor using a demo scenario; returns the incident id. */
async function incidentFor(s: Stack, scenario: Parameters<Stack["demo"]["setScenario"]>[0], body: Record<string, unknown>) {
  const m = await s.call("POST", "/api/monitors", { maxRetries: 0, ...body });
  assert.equal(m.status, 201, JSON.stringify(m.body));
  s.demo.setScenario("normal");
  await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
  s.demo.setScenario(scenario);
  const r1 = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
  await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
  s.demo.setScenario("normal");
  return { incidentId: r1.body.incident.id as number, monitorId: m.body.monitor.id as number };
}

describe("AI evidence is structural and sanitised", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("contains paths, kinds and check ids but no response values or secrets", async () => {
    const spec = await s.call("POST", "/api/specs", { name: "d", document: readFileSync(path.join(import.meta.dirname, "../demo-api/openapi.yaml"), "utf8") });
    const { incidentId } = await incidentFor(s, "renamed_field", {
      name: "with secrets",
      url: `${s.demoUrl}/users/42?api_key=SUPERSECRETQUERY`,
      auth: { type: "bearer", token: "BEARER-SECRET-123" },
      openapi: { specId: spec.body.spec.id, method: "GET", path: "/users/{id}" },
      baselineSamples: 1,
      assertions: [{ path: "name", operator: "exists" }],
    });
    const ev = await buildIncidentEvidence(s.ctx.db, incidentId);
    const text = JSON.stringify(ev);
    for (const secret of ["SUPERSECRETQUERY", "BEARER-SECRET-123", "Alex Rivera", "alex@example.com", "Hyderabad", "api_key"]) {
      assert.ok(!text.includes(secret), `evidence must not contain ${secret}`);
    }
    assert.match(ev.monitor.endpoint, /\/users\/42$/);
    assert.equal(ev.checks[0]!.failureKind, "contract_violation");
    assert.deepEqual(ev.checks[0]!.contractIssues.map((i) => i.path), ["$.name"]);
    assert.ok(ev.checks[0]!.schemaChanges.some((c) => c.kind === "property_renamed" && c.to === "$.fullName"));
    assert.equal(ev.lastHealthyCheck?.status, "passed");
    assert.equal(ev.timeline[0]!.kind, "opened");
  });

  it("never forwards JSON parser messages (they can quote the body)", async () => {
    const { incidentId } = await incidentFor(s, "invalid_json", { name: "bad json", url: `${s.demoUrl}/users/42`, driftDetection: false });
    const ev = await buildIncidentEvidence(s.ctx.db, incidentId);
    assert.equal(ev.checks[0]!.summary, "Response body is not valid JSON");
    assert.ok(!JSON.stringify(ev).includes("Alex"));
  });
});

// ------------------------------------------------------------ grounding

const evidence: IncidentEvidence = {
  incident: { id: 1, category: "contract_violation", title: "t", status: "open", openedAt: "", resolvedAt: null, failureCount: 2 },
  monitor: { method: "GET", endpoint: "http://x/users/42", validatesOpenApi: true, driftDetection: true, failureThreshold: 1 },
  timeline: [{ kind: "opened", checkId: 11, at: "" }],
  lastHealthyCheck: { checkId: 10, at: "", status: "passed", failureKind: null, httpStatus: 200, latencyMs: 5, attempts: 1, summary: null, contractIssues: [], failedAssertions: [], schemaChanges: [] },
  checks: [
    {
      checkId: 11, at: "", status: "failed", failureKind: "contract_violation", httpStatus: 200, latencyMs: 4, attempts: 1, summary: "1 contract issue(s)",
      contractIssues: [{ kind: "body", path: "$.user.name", keyword: "required", blocking: true }], failedAssertions: [],
      schemaChanges: [{ kind: "property_renamed", severity: "breaking", path: "$.user.name", from: "$.user.name", to: "$.user.fullName" }],
    },
  ],
  latencyBaseline: null,
};

const analysis = (facts: IncidentAnalysis["observedFacts"], hyp: IncidentAnalysis["hypotheses"] = []): IncidentAnalysis => ({
  summary: "s", observedFacts: facts, hypotheses: hyp, suggestedNextSteps: [], insufficientEvidence: false, insufficientEvidenceReason: "",
});

describe("grounding validator", () => {
  it("keeps facts that cite real checks and mention known paths/statuses", () => {
    const { accepted, report } = groundAnalysis(
      analysis([
        { statement: "$.user.name is missing in check 11 while HTTP 200 was returned", checkIds: [11] },
        { statement: "The $.user object changed shape", checkIds: [11, 10] },
      ]),
      evidence,
    );
    assert.equal(report.grounded, true, JSON.stringify(report));
    assert.equal(accepted.observedFacts.length, 2);
  });

  it("removes facts with no citations, invented ids, unknown paths or statuses", () => {
    const { accepted, report } = groundAnalysis(
      analysis(
        [
          { statement: "No citation here", checkIds: [] },
          { statement: "Check 99 shows a timeout", checkIds: [99] },
          { statement: "$.user.password was leaked", checkIds: [11] },
          { statement: "The server returned HTTP 503", checkIds: [11] },
          { statement: "Valid", checkIds: [11] },
        ],
        [{ statement: "A deploy may have renamed the field", confidence: "medium", supportingCheckIds: [11, 42] }],
      ),
      evidence,
    );
    assert.deepEqual(accepted.observedFacts.map((f) => f.statement), ["Valid"]);
    assert.equal(report.grounded, false);
    assert.equal(report.violations.length, 5);
    assert.deepEqual(accepted.hypotheses[0]!.supportingCheckIds, [11], "invented ids stripped from hypotheses");
  });
});

// ------------------------------------------------------------ service + API

describe("analysis API", () => {
  let s: Stack;
  let calls = 0;
  let fail = false;
  const fake: IncidentAnalyzer = {
    async analyze(ev) {
      calls++;
      if (fail) throw new AnalysisUnavailableError("The model declined to analyse this incident");
      const id = ev.checks[0]!.checkId;
      return {
        model: "fake-model",
        analysis: analysis([
          { statement: `Check ${id} failed with ${ev.checks[0]!.failureKind}`, checkIds: [id] },
          { statement: "Invented fact", checkIds: [123456] },
        ]),
      };
    },
  };
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("is disabled without an analyzer", async () => {
    const { incidentId } = await incidentFor(s, "http_500", { name: "a", url: `${s.demoUrl}/users/42` });
    const r = await s.call("POST", `/api/incidents/${incidentId}/analysis`);
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "ai_disabled");
  });

  it("stores grounded output, reuses it when evidence is unchanged, and maps provider errors", async () => {
    s.ctx.analyzer = fake;
    const { incidentId } = await incidentFor(s, "http_500", { name: "b", url: `${s.demoUrl}/users/42` });
    const r = await s.call("POST", `/api/incidents/${incidentId}/analysis`);
    assert.equal(r.status, 201);
    assert.equal(r.body.analysis.model, "fake-model");
    assert.equal(r.body.analysis.analysis.observedFacts.length, 1, "invented fact removed");
    assert.equal(r.body.analysis.grounding.grounded, false);

    const again = await s.call("POST", `/api/incidents/${incidentId}/analysis`);
    assert.equal(again.body.analysis.reused, true);
    assert.equal(calls, 1, "no second model call for identical evidence");
    await s.call("POST", `/api/incidents/${incidentId}/analysis?force=true`);
    assert.equal(calls, 2);

    const latest = await s.call("GET", `/api/incidents/${incidentId}/analysis`);
    assert.equal(latest.status, 200);

    fail = true;
    const err = await s.call("POST", `/api/incidents/${incidentId}/analysis?force=true`);
    assert.equal(err.status, 502);
    assert.equal(err.body.error.code, "ai_unavailable");
  });
});

// ------------------------------------------------------------ provider adapter

describe("Anthropic analyzer (HTTP stubbed)", () => {
  const output: IncidentAnalysis = analysis([{ statement: "Check 11 failed", checkIds: [11] }]);

  function stubClient(reply: (body: any) => object) {
    const requests: any[] = [];
    const client = new Anthropic({
      apiKey: "test-key",
      maxRetries: 0,
      fetch: (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return new Response(JSON.stringify(reply(body)), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    return { client, requests };
  }
  const message = (content: object[], stop_reason = "end_turn") => ({
    id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason, stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 50 },
  });

  it("sends structured-output request with refusal fallback and only sanitised evidence", async () => {
    const { client, requests } = stubClient(() => message([{ type: "text", text: JSON.stringify(output) }]));
    const r = await createAnthropicAnalyzer({ client }).analyze(evidence);
    assert.deepEqual(r.analysis, output);
    assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 50 });
    const req = requests[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.equal(req.fallbacks, "default");
    assert.equal(req.output_config.effort, "medium");
    assert.equal(req.output_config.format.type, "json_schema");
    assert.match(req.system, /insufficientEvidence/);
    assert.match(req.messages[0].content, /"\$\.user\.name"/);
  });

  it("turns refusals and unparseable output into AnalysisUnavailableError", async () => {
    const refused = stubClient(() => message([], "refusal"));
    await assert.rejects(createAnthropicAnalyzer({ client: refused.client }).analyze(evidence), AnalysisUnavailableError);
    const truncated = stubClient(() => message([{ type: "text", text: '{"summary": "par' }], "max_tokens"));
    await assert.rejects(createAnthropicAnalyzer({ client: truncated.client }).analyze(evidence), AnalysisUnavailableError);
  });
});
