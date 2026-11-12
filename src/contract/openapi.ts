/**
 * OpenAPI 3.0.x / 3.1.x response validation.
 *
 * Responsibilities:
 *  - parse a spec (JSON or YAML) and reject anything we can't handle safely
 *    (unsupported versions, external $refs — resolving those would mean
 *    fetching arbitrary URLs, which is an SSRF vector);
 *  - list operations so users can pick which one a monitor targets;
 *  - validate a live response's status, content type, headers and JSON body
 *    against the selected operation.
 *
 * JSON Schema validation itself is delegated to ajv. OpenAPI 3.0 schemas are a
 * dialect of draft-04/05 with extras (`nullable`, boolean `exclusiveMinimum`),
 * so we normalise them before handing them to ajv. 3.1 schemas are plain JSON
 * Schema 2020-12 and use ajv's 2020 build.
 */
import { createHash } from "node:crypto";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { jsonTypeOf, isPlainObject, preview } from "./jsonTypes.ts";

const addFormats = addFormatsModule.default;

export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
type AnyObject = Record<string, unknown>;

export class SpecError extends Error {}

export interface OperationSummary {
  method: string; // upper-case
  path: string;
  operationId: string | null;
  summary: string | null;
  responses: string[];
}

export interface ParsedSpec {
  document: AnyObject;
  openapiVersion: string;
  title: string | null;
  version: string | null;
  contentHash: string;
  operations: OperationSummary[];
}

export interface ContractIssue {
  kind: "status" | "content_type" | "header" | "body";
  /** JSON location for body issues ("$.user.name"). */
  path: string | null;
  message: string;
  keyword?: string;
  /** "info" issues are reported but don't fail the check (outside the consumer contract). */
  severity?: "error" | "info";
}

export interface ResponseToValidate {
  status: number;
  headers: Record<string, string>;
  /** Media type without parameters, lower-cased (e.g. "application/json"). */
  mediaType: string | null;
  /** Parsed JSON body; undefined when the body is empty or not JSON. */
  body: unknown;
  hasBody: boolean;
}

// ---------------------------------------------------------------- parsing

export function parseOpenApiDocument(input: string | AnyObject): ParsedSpec {
  let doc: unknown;
  if (typeof input === "string") {
    try {
      doc = input.trimStart().startsWith("{") ? JSON.parse(input) : parseYaml(input, { maxAliasCount: 100 });
    } catch (err) {
      throw new SpecError(`Could not parse specification: ${(err as Error).message}`);
    }
  } else {
    doc = structuredClone(input);
  }

  if (!isPlainObject(doc)) throw new SpecError("Specification must be a JSON/YAML object");
  const version = doc.openapi;
  if (typeof version !== "string" || !/^3\.[01]\.\d+$/.test(version)) {
    throw new SpecError(
      `Unsupported OpenAPI version ${preview(version)}: ContractPulse supports OpenAPI 3.0.x and 3.1.x (Swagger 2.0 is not supported)`,
    );
  }
  if (!isPlainObject(doc.paths)) throw new SpecError("Specification has no 'paths' object");

  assertOnlyLocalRefs(doc);

  const info = isPlainObject(doc.info) ? doc.info : {};
  const canonical = JSON.stringify(doc);
  return {
    document: doc,
    openapiVersion: version,
    title: typeof info.title === "string" ? info.title : null,
    version: typeof info.version === "string" ? info.version : null,
    contentHash: createHash("sha256").update(canonical).digest("hex"),
    operations: listOperations(doc),
  };
}

function assertOnlyLocalRefs(node: unknown, depth = 0): void {
  if (depth > 200) throw new SpecError("Specification is nested too deeply");
  if (Array.isArray(node)) {
    for (const n of node) assertOnlyLocalRefs(n, depth + 1);
  } else if (isPlainObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && (typeof v !== "string" || !v.startsWith("#/"))) {
        throw new SpecError(`Only local references ("#/...") are supported; found $ref ${preview(v)}`);
      }
      assertOnlyLocalRefs(v, depth + 1);
    }
  }
}

export function listOperations(doc: AnyObject): OperationSummary[] {
  const ops: OperationSummary[] = [];
  for (const [path, item] of Object.entries(doc.paths as AnyObject)) {
    if (!isPlainObject(item)) continue;
    for (const m of HTTP_METHODS) {
      const op = item[m];
      if (!isPlainObject(op)) continue;
      ops.push({
        method: m.toUpperCase(),
        path,
        operationId: typeof op.operationId === "string" ? op.operationId : null,
        summary: typeof op.summary === "string" ? op.summary : null,
        responses: isPlainObject(op.responses) ? Object.keys(op.responses) : [],
      });
    }
  }
  return ops;
}

export function findOperation(doc: AnyObject, method: string, path: string): AnyObject | null {
  const item = (doc.paths as AnyObject)[path];
  if (!isPlainObject(item)) return null;
  const op = item[method.toLowerCase()];
  return isPlainObject(op) ? op : null;
}

// ------------------------------------------------------------- normalising

function decodePointer(ref: string): string[] {
  return ref.slice(2).split("/").map((s) => decodeURIComponent(s).replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** Resolve a local $ref (following chains) for non-schema objects such as responses. */
export function deref(doc: AnyObject, node: unknown): unknown {
  let current = node;
  for (let i = 0; i < 20 && isPlainObject(current) && typeof current.$ref === "string"; i++) {
    let target: unknown = doc;
    for (const part of decodePointer(current.$ref)) {
      target = isPlainObject(target) || Array.isArray(target) ? (target as AnyObject)[part] : undefined;
    }
    if (target === undefined) throw new SpecError(`Unresolvable reference ${current.$ref}`);
    current = target;
  }
  return current;
}

/**
 * Convert OpenAPI 3.0 schema extensions to JSON Schema equivalents, in place.
 * Applied over the whole document; non-schema objects never carry these keys.
 */
function normalise30(node: unknown, depth = 0): void {
  if (depth > 200) return;
  if (Array.isArray(node)) {
    node.forEach((n) => normalise30(n, depth + 1));
    return;
  }
  if (!isPlainObject(node)) return;
  for (const v of Object.values(node)) normalise30(v, depth + 1);

  // exclusiveMinimum: true + minimum: 5  ->  exclusiveMinimum: 5
  for (const [flag, bound] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
    if (typeof node[flag] === "boolean") {
      if (node[flag] === true && typeof node[bound] === "number") {
        node[flag] = node[bound];
        delete node[bound];
      } else {
        delete node[flag];
      }
    }
  }

  if (node.nullable === true) {
    delete node.nullable;
    if (typeof node.type === "string") {
      node.type = [node.type, "null"];
      if (Array.isArray(node.enum) && !node.enum.includes(null)) node.enum.push(null);
    } else {
      const inner = { ...node };
      for (const k of Object.keys(node)) delete node[k];
      node.anyOf = [inner, { type: "null" }];
    }
  } else if ("nullable" in node && typeof node.nullable === "boolean") {
    delete node.nullable;
  }
}

/** writeOnly properties never appear in responses, so they can't be required there. */
function dropWriteOnlyRequired(node: unknown, depth = 0): void {
  if (depth > 200) return;
  if (Array.isArray(node)) return node.forEach((n) => dropWriteOnlyRequired(n, depth + 1));
  if (!isPlainObject(node)) return;
  if (Array.isArray(node.required) && isPlainObject(node.properties)) {
    const props = node.properties;
    node.required = node.required.filter((k) => !(isPlainObject(props[k as string]) && (props[k as string] as AnyObject).writeOnly === true));
  }
  for (const v of Object.values(node)) dropWriteOnlyRequired(v, depth + 1);
}

function rewriteRefs(node: unknown, base: string): unknown {
  if (Array.isArray(node)) return node.map((n) => rewriteRefs(n, base));
  if (!isPlainObject(node)) return node;
  const out: AnyObject = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === "$ref" && typeof v === "string" && v.startsWith("#") ? `${base}${v}` : rewriteRefs(v, base);
  }
  return out;
}

// --------------------------------------------------------------- validation

const SPEC_ID = "urn:contractpulse:openapi";

function createAjv(openapiVersion: string): Ajv {
  const opts = { strict: false, allErrors: true, validateSchema: false, logger: false as const };
  const ajv: Ajv = openapiVersion.startsWith("3.1") ? (new Ajv2020(opts) as unknown as Ajv) : new Ajv(opts);
  addFormats(ajv);
  // OpenAPI-specific formats.
  ajv.addFormat("int32", { type: "number", validate: (n: number) => Number.isInteger(n) && n >= -(2 ** 31) && n < 2 ** 31 });
  ajv.addFormat("int64", { type: "number", validate: (n: number) => Number.isInteger(n) });
  ajv.addFormat("float", { type: "number", validate: () => true });
  ajv.addFormat("double", { type: "number", validate: () => true });
  ajv.addFormat("byte", /^[A-Za-z0-9+/]*={0,2}$/);
  ajv.addFormat("binary", true);
  ajv.addFormat("password", true);
  return ajv;
}

function mediaMatches(pattern: string, actual: string): boolean {
  const p = pattern.split(";")[0]!.trim().toLowerCase();
  if (p === "*/*" || p === actual) return true;
  if (p.endsWith("/*")) return actual.startsWith(p.slice(0, -1));
  return false;
}

function isJsonMedia(mediaType: string): boolean {
  return mediaType === "application/json" || mediaType.endsWith("+json") || mediaType === "*/*" || mediaType === "application/*";
}

function instancePathToJsonPath(pointer: string): string {
  if (!pointer) return "$";
  return "$" + pointer.split("/").slice(1).map((raw) => {
    const s = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    return /^\d+$/.test(s) ? `[${s}]` : /^[A-Za-z_$][\w$-]*$/.test(s) ? `.${s}` : `[${JSON.stringify(s)}]`;
  }).join("");
}

function valueAtPointer(root: unknown, pointer: string): unknown {
  let cur = root;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) cur = cur[Number(key)];
    else if (isPlainObject(cur)) cur = cur[key];
    else return undefined;
  }
  return cur;
}

function formatAjvError(e: ErrorObject, body: unknown): ContractIssue {
  const base = instancePathToJsonPath(e.instancePath);
  const actual = valueAtPointer(body, e.instancePath);
  const p = e.params as AnyObject;
  switch (e.keyword) {
    case "type":
      return { kind: "body", path: base, keyword: e.keyword, message: `${base}: expected ${p.type}, received ${jsonTypeOf(actual)}` };
    case "required": {
      const path = `${base}.${String(p.missingProperty)}`;
      return { kind: "body", path, keyword: e.keyword, message: `${path}: required property missing` };
    }
    case "additionalProperties": {
      const path = `${base}.${String(p.additionalProperty)}`;
      return { kind: "body", path, keyword: e.keyword, message: `${path}: unexpected property (additionalProperties is false)` };
    }
    case "enum":
      return { kind: "body", path: base, keyword: e.keyword, message: `${base}: expected one of ${preview(p.allowedValues)}, received ${preview(actual)}` };
    case "anyOf":
    case "oneOf":
      return { kind: "body", path: base, keyword: e.keyword, message: `${base}: value does not match the allowed schema alternatives (${e.keyword})` };
    default:
      return { kind: "body", path: base, keyword: e.keyword, message: `${base}: ${e.message ?? "invalid"} (received ${preview(actual, 60)})` };
  }
}

const MAX_ISSUES = 50;

/** Validates responses for one operation of one spec. Compiled schemas are cached per (status, media type). */
export class OperationValidator {
  private readonly ajv: Ajv;
  private readonly doc: AnyObject;
  private readonly operation: AnyObject;
  private readonly compiled = new Map<string, ValidateFunction>();
  readonly method: string;
  readonly path: string;

  constructor(parsed: Pick<ParsedSpec, "document" | "openapiVersion">, method: string, path: string) {
    const doc = structuredClone(parsed.document);
    if (!parsed.openapiVersion.startsWith("3.1")) normalise30(doc);
    dropWriteOnlyRequired(doc);
    const op = findOperation(doc, method, path);
    if (!op) throw new SpecError(`Operation ${method.toUpperCase()} ${path} not found in specification`);
    this.doc = doc;
    this.operation = op;
    this.method = method.toUpperCase();
    this.path = path;
    this.ajv = createAjv(parsed.openapiVersion);
    this.ajv.addSchema(doc, SPEC_ID);
  }

  private selectResponse(status: number): { key: string; response: AnyObject } | null {
    const responses = deref(this.doc, this.operation.responses);
    if (!isPlainObject(responses)) return null;
    const range = `${String(status)[0]}XX`;
    const key = [String(status), range, range.toLowerCase(), "default"].find((k) => Object.hasOwn(responses, k));
    if (!key) return null;
    const response = deref(this.doc, responses[key]);
    return isPlainObject(response) ? { key, response } : null;
  }

  validate(res: ResponseToValidate): ContractIssue[] {
    const issues: ContractIssue[] = [];
    const selected = this.selectResponse(res.status);
    if (!selected) {
      const responses = deref(this.doc, this.operation.responses);
      const documented = isPlainObject(responses) ? Object.keys(responses).join(", ") : "none";
      issues.push({ kind: "status", path: null, message: `status: ${res.status} is not a documented response (documented: ${documented})` });
      return issues;
    }
    const { key, response } = selected;

    // Headers
    const headers = deref(this.doc, response.headers);
    if (isPlainObject(headers)) {
      for (const [name, rawHeader] of Object.entries(headers)) {
        if (name.toLowerCase() === "content-type") continue; // governed by `content`, per spec
        const h = deref(this.doc, rawHeader);
        if (!isPlainObject(h)) continue;
        const value = res.headers[name.toLowerCase()];
        if (value === undefined) {
          if (h.required === true) issues.push({ kind: "header", path: null, message: `header ${name}: required header missing` });
          continue;
        }
        const schema = deref(this.doc, h.schema);
        const type = isPlainObject(schema) ? schema.type : undefined;
        const bad =
          (type === "integer" && !/^-?\d+$/.test(value.trim())) ||
          (type === "number" && (value.trim() === "" || Number.isNaN(Number(value)))) ||
          (type === "boolean" && !/^(true|false)$/.test(value.trim()));
        if (bad) issues.push({ kind: "header", path: null, message: `header ${name}: expected ${String(type)}, received ${preview(value)}` });
      }
    }

    // Content
    const content = response.content;
    if (!isPlainObject(content) || Object.keys(content).length === 0) return issues;
    if (!res.hasBody) {
      issues.push({ kind: "body", path: "$", message: `body: response ${key} documents a body, but none was returned` });
      return issues;
    }
    const actualMedia = res.mediaType ?? "";
    const mediaKey =
      Object.keys(content).find((k) => k.split(";")[0]!.trim().toLowerCase() === actualMedia) ??
      Object.keys(content).find((k) => mediaMatches(k, actualMedia));
    if (!mediaKey) {
      issues.push({
        kind: "content_type",
        path: null,
        message: `content-type: received ${res.mediaType ?? "none"}, documented: ${Object.keys(content).join(", ")}`,
      });
      return issues;
    }
    const media = deref(this.doc, content[mediaKey]);
    if (!isPlainObject(media) || media.schema === undefined || !isJsonMedia(actualMedia)) return issues;
    if (res.body === undefined) {
      issues.push({ kind: "body", path: "$", message: "body: expected a JSON body" });
      return issues;
    }

    const validateFn = this.compile(`${key}|${mediaKey}`, media.schema);
    if (!validateFn(res.body)) {
      const seen = new Set<string>();
      for (const e of validateFn.errors ?? []) {
        const issue = formatAjvError(e, res.body);
        if (seen.has(issue.message)) continue;
        seen.add(issue.message);
        issues.push(issue);
        if (issues.length >= MAX_ISSUES) break;
      }
    }
    return issues;
  }

  private compile(cacheKey: string, schema: unknown): ValidateFunction {
    let fn = this.compiled.get(cacheKey);
    if (!fn) {
      try {
        fn = this.ajv.compile(rewriteRefs(schema, SPEC_ID) as AnyObject);
      } catch (err) {
        throw new SpecError(`Response schema could not be compiled: ${(err as Error).message}`);
      }
      this.compiled.set(cacheKey, fn);
    }
    return fn;
  }
}

/** Small bounded cache: compiling schemas is the expensive part of validation. */
const validatorCache = new Map<string, OperationValidator>();
const CACHE_LIMIT = 200;

export function getOperationValidator(
  parsed: Pick<ParsedSpec, "document" | "openapiVersion" | "contentHash">,
  method: string,
  path: string,
): OperationValidator {
  const key = `${parsed.contentHash}|${method.toUpperCase()}|${path}`;
  let v = validatorCache.get(key);
  if (!v) {
    v = new OperationValidator(parsed, method, path);
    if (validatorCache.size >= CACHE_LIMIT) validatorCache.delete(validatorCache.keys().next().value!);
    validatorCache.set(key, v);
  }
  return v;
}

/**
 * A copy of the document with OpenAPI 3.0 schema quirks converted to plain
 * JSON Schema (nullable → type arrays, etc.), so 3.0 and 3.1 documents can be
 * compared on equal terms.
 */
export function normalisedDocument(parsed: Pick<ParsedSpec, "document" | "openapiVersion">): AnyObject {
  const doc = structuredClone(parsed.document);
  if (!parsed.openapiVersion.startsWith("3.1")) normalise30(doc);
  dropWriteOnlyRequired(doc);
  return doc;
}
