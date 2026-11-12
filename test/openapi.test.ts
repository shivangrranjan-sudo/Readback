import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { OperationValidator, parseOpenApiDocument, SpecError } from "../src/contract/openapi.ts";

const demoSpec = readFileSync(path.join(import.meta.dirname, "../demo-api/openapi.yaml"), "utf8");
const goodUser = {
  id: 42, name: "Alex", email: "a@example.com", active: true, roles: ["admin"],
  address: { city: "Pune" }, createdAt: "2024-01-15T10:30:00Z",
};
const ok = { status: 200, headers: { "x-ratelimit-remaining": "9" }, mediaType: "application/json", hasBody: true };

describe("OpenAPI parsing", () => {
  it("parses YAML and lists operations", () => {
    const p = parseOpenApiDocument(demoSpec);
    assert.equal(p.openapiVersion, "3.0.3");
    assert.deepEqual(p.operations.map((o) => `${o.method} ${o.path}`), ["GET /users/{id}", "GET /users"]);
    assert.match(p.contentHash, /^[0-9a-f]{64}$/);
  });

  it("rejects unsupported versions, missing paths and external refs", () => {
    assert.throws(() => parseOpenApiDocument({ swagger: "2.0", paths: {} }), SpecError);
    assert.throws(() => parseOpenApiDocument({ openapi: "3.0.0" }), /paths/);
    assert.throws(
      () => parseOpenApiDocument({ openapi: "3.0.0", paths: { "/a": { get: { responses: { 200: { $ref: "http://evil/x.yaml" } } } } } }),
      /Only local references/,
    );
    assert.throws(() => parseOpenApiDocument("{not json"), SpecError);
  });
});

describe("OpenAPI response validation (3.0)", () => {
  const v = new OperationValidator(parseOpenApiDocument(demoSpec), "GET", "/users/{id}");

  it("accepts a conforming response", () => {
    assert.deepEqual(v.validate({ ...ok, body: goodUser }), []);
  });

  it("reports missing required properties precisely", () => {
    const { email: _e, ...rest } = goodUser;
    const issues = v.validate({ ...ok, body: rest });
    assert.deepEqual(issues.map((i) => i.message), ["$.email: required property missing"]);
  });

  it("reports wrong types and nested problems", () => {
    const issues = v.validate({ ...ok, body: { ...goodUser, id: "42", address: { city: 5 } } });
    const msgs = issues.map((i) => i.message);
    assert.ok(msgs.includes("$.id: expected integer, received string"), msgs.join("\n"));
    assert.ok(msgs.includes("$.address.city: expected string, received number"), msgs.join("\n"));
  });

  it("validates enums, formats and array items", () => {
    const msgs = v.validate({ ...ok, body: { ...goodUser, roles: ["root"], email: "nope" } }).map((i) => i.message);
    assert.ok(msgs.some((m) => m.startsWith("$.roles[0]: expected one of")), msgs.join("\n"));
    assert.ok(msgs.some((m) => m.startsWith('$.email: must match format "email"')), msgs.join("\n"));
  });

  it("honours nullable: true", () => {
    assert.deepEqual(v.validate({ ...ok, body: { ...goodUser, nickname: null } }), []);
    assert.equal(v.validate({ ...ok, body: { ...goodUser, email: null } }).length, 1, "email is not nullable");
  });

  it("checks status, content type and required headers", () => {
    assert.match(v.validate({ ...ok, status: 500, body: {} })[0]!.message, /500 is not a documented response/);
    assert.match(v.validate({ ...ok, mediaType: "text/html", body: undefined })[0]!.message, /content-type: received text\/html/);
    const h = v.validate({ ...ok, headers: {}, body: goodUser });
    assert.deepEqual(h.map((i) => i.message), ["header X-RateLimit-Remaining: required header missing"]);
    const t = v.validate({ ...ok, headers: { "x-ratelimit-remaining": "lots" }, body: goodUser });
    assert.match(t[0]!.message, /expected integer/);
  });

  it("uses documented error responses", () => {
    assert.deepEqual(v.validate({ ...ok, status: 404, body: { error: "nf" } }), []);
  });
});

describe("OpenAPI 3.1 and 3.0 quirks", () => {
  it("validates 3.1 documents with JSON Schema 2020-12 semantics", () => {
    const spec = parseOpenApiDocument({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/x": {
          get: {
            responses: {
              "2XX": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", required: ["v"], properties: { v: { type: ["string", "null"] } } } } },
              },
            },
          },
        },
      },
    });
    const v = new OperationValidator(spec, "get", "/x");
    const base = { status: 201, headers: {}, mediaType: "application/json", hasBody: true };
    assert.deepEqual(v.validate({ ...base, body: { v: null } }), []);
    assert.equal(v.validate({ ...base, body: { v: 1 } }).length, 1);
  });

  it("converts boolean exclusiveMinimum and ignores writeOnly required props", () => {
    const spec = parseOpenApiDocument({
      openapi: "3.0.1",
      info: { title: "t", version: "1" },
      paths: {
        "/x": {
          get: {
            responses: {
              default: {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["n", "password"],
                      properties: { n: { type: "number", minimum: 0, exclusiveMinimum: true }, password: { type: "string", writeOnly: true } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const v = new OperationValidator(spec, "GET", "/x");
    const base = { status: 200, headers: {}, mediaType: "application/json", hasBody: true };
    assert.deepEqual(v.validate({ ...base, body: { n: 1 } }), []);
    assert.equal(v.validate({ ...base, body: { n: 0 } }).length, 1);
  });

  it("throws for operations that do not exist", () => {
    assert.throws(() => new OperationValidator(parseOpenApiDocument(demoSpec), "POST", "/users/{id}"), SpecError);
  });
});
