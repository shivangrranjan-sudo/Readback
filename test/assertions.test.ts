import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertionListSchema, evaluateAssertions, type Assertion } from "../src/contract/assertions.ts";
import { parsePath, PathSyntaxError, pathMatchesPrefix, resolvePath } from "../src/contract/path.ts";

const body = {
  id: 1,
  title: "Buy milk",
  completed: false,
  user: { name: "Alex", tags: ["a", "b"], address: { city: "Pune" } },
  items: [{ id: 1, price: 5 }, { id: 2, price: 7 }],
  empty: [],
  nothing: null,
};
const ctx = { status: 200, headers: { "content-type": "application/json", "x-version": "2" }, body, latencyMs: 120 };

function run(a: unknown) {
  const parsed = assertionListSchema.parse([a]) as Assertion[];
  return evaluateAssertions(parsed, ctx)[0]!;
}

describe("property paths", () => {
  it("parses dotted, indexed, wildcard and root paths", () => {
    assert.deepEqual(parsePath("user.name"), [{ kind: "property", name: "user" }, { kind: "property", name: "name" }]);
    assert.deepEqual(parsePath("$.items[0].id"), [
      { kind: "property", name: "items" }, { kind: "index", index: 0 }, { kind: "property", name: "id" },
    ]);
    assert.deepEqual(parsePath("items[*]"), [{ kind: "property", name: "items" }, { kind: "wildcard" }]);
    assert.deepEqual(parsePath("$"), []);
    assert.deepEqual(parsePath("[0].id"), [{ kind: "index", index: 0 }, { kind: "property", name: "id" }]);
  });

  it("rejects malformed and dangerous paths", () => {
    for (const bad of ["a..b", "a.", ".a", "a[x]", "a[-1]", "__proto__.x", "a.constructor", "a b", "a.[0]", "a[0"]) {
      assert.throws(() => parsePath(bad), PathSyntaxError, bad);
    }
  });

  it("resolves wildcards to concrete paths", () => {
    const r = resolvePath(body, parsePath("items[*].price"));
    assert.deepEqual(r.map((x) => [x.path, x.value]), [["$.items[0].price", 5], ["$.items[1].price", 7]]);
  });

  it("does not resolve inherited properties", () => {
    const r = resolvePath({}, parsePath("toString"));
    assert.equal(r[0]!.found, false);
  });

  it("matches ignore-path prefixes", () => {
    assert.ok(pathMatchesPrefix("$.meta.requestId", parsePath("meta")));
    assert.ok(pathMatchesPrefix("$.items[3].ts", parsePath("items[*].ts")));
    assert.ok(!pathMatchesPrefix("$.metadata", parsePath("meta")));
  });
});

describe("assertion schema", () => {
  it("accepts the legacy {path, operator, expected} format", () => {
    const [a] = assertionListSchema.parse([{ path: "id", operator: "type", expected: "number" }]);
    assert.equal(a!.target, "body");
  });

  it("rejects unknown operators, bad types and bad paths", () => {
    assert.throws(() => assertionListSchema.parse([{ path: "id", operator: "regex", expected: ".*" }]));
    assert.throws(() => assertionListSchema.parse([{ path: "id", operator: "type", expected: "date" }]));
    assert.throws(() => assertionListSchema.parse([{ path: "a..b", operator: "exists" }]));
    assert.throws(() => assertionListSchema.parse([{ path: "id", operator: "equals", expected: { a: 1 } }]));
  });
});

describe("assertion evaluation", () => {
  it("passes type, equals, exists on matching data", () => {
    assert.equal(run({ path: "id", operator: "type", expected: "number" }).passed, true);
    assert.equal(run({ path: "id", operator: "type", expected: "integer" }).passed, true);
    assert.equal(run({ path: "title", operator: "type", expected: "string" }).passed, true);
    assert.equal(run({ path: "completed", operator: "equals", expected: false }).passed, true);
    assert.equal(run({ path: "user.address.city", operator: "exists" }).passed, true);
    assert.equal(run({ path: "nothing", operator: "type", expected: "null" }).passed, true);
    assert.equal(run({ path: "user.tags", operator: "type", expected: "array" }).passed, true);
  });

  it("distinguishes arrays and null from objects", () => {
    const r = run({ path: "user.tags", operator: "type", expected: "object" });
    assert.equal(r.passed, false);
    assert.equal(r.actual, "array");
    assert.equal(run({ path: "nothing", operator: "type", expected: "object" }).passed, false);
  });

  it("reports missing fields with expected/actual and a clear message", () => {
    const r = run({ path: "user.email", operator: "type", expected: "string" });
    assert.equal(r.passed, false);
    assert.equal(r.expected, "string");
    assert.equal(r.actual, null);
    assert.equal(r.message, "$.user.email: required property missing");
  });

  it("reports type mismatches", () => {
    const r = run({ path: "title", operator: "type", expected: "number" });
    assert.equal(r.message, "$.title: expected number, received string");
    assert.equal(r.actual, "string");
  });

  it("reports equality mismatches", () => {
    const r = run({ path: "completed", operator: "equals", expected: true });
    assert.equal(r.passed, false);
    assert.equal(r.actual, false);
    assert.match(r.message!, /expected true, received false/);
  });

  it("supports notExists, notEquals, oneOf, comparisons and lengths", () => {
    assert.equal(run({ path: "secret", operator: "notExists" }).passed, true);
    assert.equal(run({ path: "id", operator: "notExists" }).passed, false);
    assert.equal(run({ path: "title", operator: "notEquals", expected: "x" }).passed, true);
    assert.equal(run({ path: "user.name", operator: "oneOf", expected: ["Alex", "Sam"] }).passed, true);
    assert.equal(run({ path: "id", operator: "gte", expected: 1 }).passed, true);
    assert.equal(run({ path: "id", operator: "gt", expected: 1 }).passed, false);
    assert.equal(run({ path: "title", operator: "lt", expected: 3 }).message, "$.title: expected number for comparison, received string");
    assert.equal(run({ path: "user.tags", operator: "minLength", expected: 2 }).passed, true);
    assert.equal(run({ path: "user.tags", operator: "maxLength", expected: 1 }).passed, false);
  });

  it("applies wildcard assertions to every element and lists failures", () => {
    assert.equal(run({ path: "items[*].price", operator: "type", expected: "number" }).passed, true);
    const r = run({ path: "items[*].price", operator: "lt", expected: 6 });
    assert.equal(r.passed, false);
    assert.equal(r.message, "$.items[1].price: expected < 6, received 7");
  });

  it("fails wildcard assertions that match nothing (except notExists)", () => {
    assert.equal(run({ path: "empty[*].id", operator: "exists" }).passed, false);
    assert.equal(run({ path: "empty[*].id", operator: "notExists" }).passed, true);
  });

  it("evaluates status, header and latency assertions", () => {
    assert.equal(run({ target: "status", operator: "equals", expected: 200 }).passed, true);
    assert.equal(run({ target: "status", operator: "oneOf", expected: [201, 202] }).passed, false);
    assert.equal(run({ target: "header", name: "Content-Type", operator: "contains", expected: "json" }).passed, true);
    assert.equal(run({ target: "header", name: "X-Version", operator: "equals", expected: "2" }).passed, true);
    assert.equal(run({ target: "header", name: "X-Missing", operator: "exists" }).message, "header X-Missing: required header missing");
    assert.equal(run({ target: "latency", operator: "lt", expected: 100 }).message, "latency: expected < 100ms, received 120ms");
  });

  it("fails body assertions when there is no JSON body", () => {
    const [a] = assertionListSchema.parse([{ path: "id", operator: "exists" }]);
    const [r] = evaluateAssertions([a!], { ...ctx, body: undefined });
    assert.equal(r!.passed, false);
    assert.match(r!.message!, /no JSON body/);
  });
});
