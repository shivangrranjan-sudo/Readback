import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { parsePath, pathsOverlap } from "../src/contract/path.ts";
import { startStack } from "./helpers.ts";

describe("path overlap", () => {
  const p = (s: string) => parsePath(s);
  it("treats ancestors, descendants and equal paths as overlapping", () => {
    assert.ok(pathsOverlap("$.address", p("address.city")), "ancestor removed");
    assert.ok(pathsOverlap("$.address.city", p("address.city")), "equal");
    assert.ok(pathsOverlap("$.address.city.name", p("address.city")), "descendant");
    assert.ok(pathsOverlap("$", p("id")), "root change affects everything");
    assert.ok(pathsOverlap("$.items[3].id", p("items[*].id")), "indices match wildcards");
  });
  it("does not overlap siblings or name prefixes", () => {
    assert.ok(!pathsOverlap("$.address.postcode", p("address.city")));
    assert.ok(!pathsOverlap("$.names", p("name")));
    assert.ok(!pathsOverlap("$.items[*].price", p("items[*].id")));
  });
});

describe("consumer-driven contracts (end to end)", () => {
  let s: Awaited<ReturnType<typeof startStack>>;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("inferred drift outside consumed fields is informational", async () => {
    const m = await s.call("POST", "/api/monitors", {
      name: "consumer", url: `${s.demoUrl}/users/42`, baselineSamples: 1, maxRetries: 0, consumedPaths: ["id", "email"],
    });
    assert.deepEqual(m.body.monitor.consumedPaths, ["id", "email"]);
    const id = m.body.monitor.id;
    await s.call("POST", `/api/monitors/${id}/check`); // learns baseline

    s.demo.setScenario("renamed_field"); // name -> fullName: this consumer doesn't read name
    const renamed = await s.call("POST", `/api/monitors/${id}/check`);
    assert.equal(renamed.body.check.status, "passed");
    const change = renamed.body.check.schemaChanges[0];
    assert.equal(change.kind, "property_renamed");
    assert.equal(change.severity, "non_breaking");
    assert.equal(change.outsideConsumerContract, true);

    s.demo.setScenario("missing_field"); // email removed: this consumer DOES read it
    const missing = await s.call("POST", `/api/monitors/${id}/check`);
    assert.equal(missing.body.check.failureKind, "contract_violation");
    assert.match(missing.body.check.errorMessage, /\$\.email: field used by this consumer is missing/);
    s.demo.setScenario("normal");
  });

  it("OpenAPI violations outside consumed fields don't fail the check", async () => {
    const spec = await s.call("POST", "/api/specs", {
      name: "demo",
      document: readFileSync(path.join(import.meta.dirname, "../demo-api/openapi.yaml"), "utf8"),
    });
    const m = await s.call("POST", "/api/monitors", {
      name: "consumer+spec", url: `${s.demoUrl}/users/42`, driftDetection: false, maxRetries: 0,
      openapi: { specId: spec.body.spec.id, method: "GET", path: "/users/{id}" },
      consumedPaths: ["id"],
    });
    const id = m.body.monitor.id;
    s.demo.setScenario("renamed_field");
    const r = await s.call("POST", `/api/monitors/${id}/check`);
    assert.equal(r.body.check.status, "passed");
    assert.deepEqual(r.body.check.contractIssues.map((i: { severity: string }) => i.severity), ["info"]);

    s.demo.setScenario("wrong_type"); // id is a string now: consumed → fails
    const bad = await s.call("POST", `/api/monitors/${id}/check`);
    assert.equal(bad.body.check.failureKind, "contract_violation");
    assert.match(bad.body.check.errorMessage, /OpenAPI contract violated: \$\.id: expected integer/);
    s.demo.setScenario("normal");
  });

  it("validates consumed paths", async () => {
    const r = await s.call("POST", "/api/monitors", { name: "x", url: `${s.demoUrl}/users/42`, consumedPaths: ["a..b"] });
    assert.equal(r.status, 400);
  });
});
