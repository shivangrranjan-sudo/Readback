import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffSchemas, fingerprintChanges, inferSchema, mergeSchemas } from "../src/contract/schemaInference.ts";

const user = { id: 42, name: "Alex", email: "a@x.io", address: { city: "Pune" }, tags: ["a"] };
const learn = (...samples: unknown[]) => samples.map((s) => inferSchema(s)).reduce((a, b) => mergeSchemas(a, b));
const kinds = (changes: { kind: string; path: string }[]) => changes.map((c) => `${c.kind} ${c.path}`);

describe("schema inference", () => {
  it("infers nested structure without storing values", () => {
    const s = inferSchema(user);
    assert.deepEqual(s.types, ["object"]);
    assert.deepEqual(s.required, ["address", "email", "id", "name", "tags"]);
    assert.deepEqual(s.properties!.tags!.items!.types, ["string"]);
    assert.ok(!JSON.stringify(s).includes("Alex"), "values must not be stored");
  });

  it("merging learns optional and nullable fields", () => {
    const s = learn(user, { ...user, email: null }, { id: 1, name: "B", address: { city: "X" }, tags: [] });
    assert.deepEqual(s.properties!.email!.types, ["null", "string"]);
    assert.ok(!s.required!.includes("email"), "email absent in one sample → optional");
    assert.ok(s.required!.includes("id"));
  });
});

describe("schema diff", () => {
  const baseline = learn(user, user);

  it("reports no changes for a conforming response", () => {
    assert.deepEqual(diffSchemas(baseline, inferSchema({ ...user, name: "Someone else", tags: [] })), []);
  });

  it("detects removed required properties", () => {
    const { email: _e, ...rest } = user;
    const changes = diffSchemas(baseline, inferSchema(rest));
    assert.deepEqual(kinds(changes), ["property_removed $.email"]);
    assert.equal(changes[0]!.severity, "breaking");
  });

  it("detects type changes, including nested ones", () => {
    const changes = diffSchemas(baseline, inferSchema({ ...user, id: "42", address: { city: { n: 1 } } }));
    assert.deepEqual(kinds(changes), ["type_changed $.address.city", "type_changed $.id"]);
    assert.match(changes[1]!.message, /\$\.id: expected number, received string/);
  });

  it("detects a newly-null field separately from a type change", () => {
    const changes = diffSchemas(baseline, inferSchema({ ...user, email: null }));
    assert.deepEqual(kinds(changes), ["became_nullable $.email"]);
  });

  it("reports added properties as non-breaking", () => {
    const changes = diffSchemas(baseline, inferSchema({ ...user, nickname: "Al" }));
    assert.deepEqual(kinds(changes), ["property_added $.nickname"]);
    assert.equal(changes[0]!.severity, "non_breaking");
  });

  it("recognises an unambiguous rename", () => {
    const { name, ...rest } = user;
    const changes = diffSchemas(baseline, inferSchema({ ...rest, fullName: name }));
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.kind, "property_renamed");
    assert.equal(changes[0]!.from, "$.name");
    assert.equal(changes[0]!.to, "$.fullName");
  });

  it("does not pair a rename when the types differ", () => {
    const { name: _n, ...rest } = user;
    const changes = diffSchemas(baseline, inferSchema({ ...rest, fullName: 123 }));
    assert.deepEqual(kinds(changes), ["property_added $.fullName", "property_removed $.name"]);
  });

  it("diffs array element structure", () => {
    const b = learn({ items: [{ id: 1, name: "a" }] });
    const changes = diffSchemas(b, inferSchema({ items: [{ id: 1 }, { id: "2", name: "b" }] }));
    // Elements are merged: id is number|string (changed), name present in one element only.
    assert.ok(kinds(changes).includes("type_changed $.items[*].id"));
  });

  it("tolerates optional fields being absent and union types", () => {
    const b = learn({ a: 1, b: "x" }, { a: "one" });
    assert.deepEqual(diffSchemas(b, inferSchema({ a: "two" })), []);
    assert.deepEqual(diffSchemas(b, inferSchema({ a: 3, b: "y" })), []);
  });

  it("does not flag arrays that were only ever empty", () => {
    const b = learn({ list: [] });
    assert.deepEqual(diffSchemas(b, inferSchema({ list: [{ x: 1 }] })), []);
  });

  it("respects ignore paths", () => {
    const b = learn({ data: 1, meta: { requestId: "x" } });
    const changes = diffSchemas(b, inferSchema({ data: 1, meta: { requestId: 5, extra: true } }), { ignorePaths: ["meta"] });
    assert.deepEqual(changes, []);
  });

  it("detects a root type change", () => {
    assert.deepEqual(kinds(diffSchemas(baseline, inferSchema([user]))), ["type_changed $"]);
  });

  it("produces stable fingerprints regardless of change order", () => {
    const c = diffSchemas(baseline, inferSchema({ ...user, id: "1", tags: "x" }));
    assert.equal(fingerprintChanges(c), fingerprintChanges([...c].reverse()));
  });
});
