import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { parseOpenApiDocument } from "../src/contract/openapi.ts";
import { diffSpecs, type SpecDiff } from "../src/contract/specDiff.ts";
import { startStack } from "./helpers.ts";

const read = (f: string) => readFileSync(path.join(import.meta.dirname, "../demo-api", f), "utf8");
const v1 = parseOpenApiDocument(read("openapi.yaml"));
const v2 = parseOpenApiDocument(read("openapi-v2.yaml"));

const find = (d: SpecDiff, kind: string, where?: string) =>
  d.operations.flatMap((o) => o.changes.map((c) => ({ ...c, op: `${o.method} ${o.path}` }))).filter((c) => c.kind === kind && (!where || c.location.includes(where)));

/** Build a tiny spec whose GET /x 200 response has the given schema. */
const spec = (schema: object, version = "3.1.0", extra: object = {}) =>
  parseOpenApiDocument({
    openapi: version,
    info: { title: "t", version: "1" },
    paths: { "/x": { get: { ...extra, responses: { "200": { description: "ok", content: { "application/json": { schema } } } } } } },
  });

describe("OpenAPI version diff (demo v1 → v2)", () => {
  const d = diffSpecs(v1, v2);

  it("flags removed operations as breaking", () => {
    const removed = d.operations.find((o) => o.path === "/users");
    assert.equal(removed?.status, "removed");
    assert.equal(removed?.changes[0]?.severity, "breaking");
  });

  it("classifies response schema changes from the client's perspective", () => {
    assert.equal(find(d, "property_removed", "$.name")[0]?.severity, "breaking");
    assert.equal(find(d, "became_optional", "$.email")[0]?.severity, "breaking");
    assert.equal(find(d, "became_nullable", "$.email")[0]?.severity, "breaking", "3.0 nullable is understood");
    assert.equal(find(d, "enum_value_added", "$.roles[*]")[0]?.message, '$.roles[*]: new possible value "owner"');
    assert.equal(find(d, "property_added", "$.fullName")[0]?.severity, "info");
    assert.equal(find(d, "property_added", "$.updatedAt")[0]?.severity, "info");
  });

  it("flags new required request parameters", () => {
    assert.equal(find(d, "required_parameter_added", "query:tenant")[0]?.severity, "breaking");
  });

  it("summarises counts", () => {
    assert.ok(d.summary.breaking >= 6, JSON.stringify(d.summary));
    assert.ok(d.summary.info >= 2);
  });

  it("reports nothing for identical specs", () => {
    assert.deepEqual(diffSpecs(v1, v1), { summary: { breaking: 0, warning: 0, info: 0 }, operations: [] });
  });
});

describe("OpenAPI diff rules", () => {
  it("type widening is breaking, narrowing is safe", () => {
    const widened = diffSpecs(spec({ type: "integer" }), spec({ type: "number" }));
    assert.equal(widened.operations[0]!.changes.map((c) => c.kind).join(), "integer_widened_to_number");
    const narrowed = diffSpecs(spec({ type: ["string", "number"] }), spec({ type: "string" }));
    assert.deepEqual(narrowed.operations[0]!.changes.map((c) => [c.kind, c.severity]), [["type_narrowed", "info"]]);
  });

  it("optional property removal is a warning; optional → required is info", () => {
    const a = spec({ type: "object", required: ["a"], properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } } });
    const b = spec({ type: "object", required: ["a", "c"], properties: { a: { type: "string" }, c: { type: "string" } } });
    const kinds = diffSpecs(a, b).operations[0]!.changes.map((c) => `${c.kind}:${c.severity}`).sort();
    assert.deepEqual(kinds, ["became_required:info", "optional_property_removed:warning"]);
  });

  it("follows $ref and allOf, and survives recursive schemas", () => {
    const mk = (extraProp: object) =>
      parseOpenApiDocument({
        openapi: "3.1.0",
        info: { title: "t", version: "1" },
        paths: { "/x": { get: { responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } } } } } },
        components: {
          schemas: {
            Base: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
            Node: { allOf: [{ $ref: "#/components/schemas/Base" }, { type: "object", properties: { child: { $ref: "#/components/schemas/Node" }, ...extraProp } }] },
          },
        },
      });
    assert.equal(diffSpecs(mk({}), mk({})).operations.length, 0);
    const d = diffSpecs(mk({ label: { type: "string" } }), mk({}));
    assert.deepEqual(d.operations[0]!.changes.map((c) => c.kind), ["optional_property_removed"]);
  });

  it("removed 2xx responses are breaking, removed error responses are warnings", () => {
    const a = parseOpenApiDocument({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths: { "/x": { get: { responses: { "200": { description: "" }, "404": { description: "" } } } } } });
    const b = parseOpenApiDocument({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths: { "/x": { get: { responses: { "201": { description: "" } } } } } });
    const ch = diffSpecs(a, b).operations[0]!.changes.map((c) => `${c.location}:${c.severity}`).sort();
    assert.deepEqual(ch, ["response 200:breaking", "response 201:info", "response 404:warning"]);
  });
});

describe("spec comparison API", () => {
  let s: Awaited<ReturnType<typeof startStack>>;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("shows which monitors a new version would break, then migrates the safe ones", async () => {
    const a = await s.call("POST", "/api/specs", { name: "demo v1", document: read("openapi.yaml") });
    const b = await s.call("POST", "/api/specs", { name: "demo v2", document: read("openapi-v2.yaml") });
    const one = await s.call("POST", "/api/monitors", { name: "get user", url: `${s.demoUrl}/users/42`, openapi: { specId: a.body.spec.id, method: "GET", path: "/users/{id}" } });
    const list = await s.call("POST", "/api/monitors", { name: "list users", url: `${s.demoUrl}/users`, openapi: { specId: a.body.spec.id, method: "GET", path: "/users" } });

    const cmp = await s.call("GET", `/api/specs/${a.body.spec.id}/compare/${b.body.spec.id}`);
    assert.equal(cmp.status, 200);
    const affected = Object.fromEntries(cmp.body.affectedMonitors.map((m: { monitorId: number }) => [m.monitorId, m]));
    assert.ok(affected[one.body.monitor.id].breaking >= 4);
    assert.equal(affected[list.body.monitor.id].operationRemoved, true);

    // Candidate documents can be compared without being saved.
    const adhoc = await s.call("POST", `/api/specs/${a.body.spec.id}/compare`, { document: read("openapi-v2.yaml") });
    assert.deepEqual(adhoc.body.diff.summary, cmp.body.diff.summary);
    assert.equal((await s.call("POST", `/api/specs/${a.body.spec.id}/compare`, { document: "openapi: 2.0" })).status, 400);

    const mig = await s.call("POST", `/api/specs/${a.body.spec.id}/migrate-monitors`, { toSpecId: b.body.spec.id });
    assert.deepEqual(mig.body.moved, [one.body.monitor.id]);
    assert.equal(mig.body.skipped[0].monitorId, list.body.monitor.id);
    const moved = await s.call("GET", `/api/monitors/${one.body.monitor.id}`);
    assert.equal(moved.body.monitor.openapi.specId, b.body.spec.id);
  });
});
