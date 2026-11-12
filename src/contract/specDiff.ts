/**
 * Compare two versions of an OpenAPI document and classify every change by
 * its impact on API *clients* — the perspective ContractPulse monitors from.
 *
 * Responses (what clients receive) — "be careful what you start sending":
 *   breaking  operation removed; documented 2xx status or media type removed;
 *             required property removed; property became optional; a type is
 *             now possible that wasn't before (incl. null); new enum value
 *   warning   optional property removed; response header removed; format or
 *             oneOf/anyOf composition changed (can't be judged structurally)
 *   info      property/status/media type/operation added; type narrowed;
 *             enum value removed; optional → required
 *
 * Requests (what clients send):
 *   breaking  new required parameter; parameter became required; request
 *             body became required
 *   warning   parameter removed
 *   info      optional parameter added
 *
 * The comparison is structural and conservative: when it can't prove a
 * change is safe it reports a warning rather than staying silent.
 */
import { deref, HTTP_METHODS, normalisedDocument, type ParsedSpec } from "./openapi.ts";
import { isPlainObject } from "./jsonTypes.ts";

type AnyObject = Record<string, unknown>;
export type DiffSeverity = "breaking" | "warning" | "info";

export interface SpecChange {
  severity: DiffSeverity;
  kind: string;
  /** Human-readable location, e.g. "response 200 application/json $.user.name". */
  location: string;
  message: string;
}

export interface OperationDiff {
  method: string;
  path: string;
  status: "removed" | "added" | "changed";
  changes: SpecChange[];
}

export interface SpecDiff {
  summary: Record<DiffSeverity, number>;
  operations: OperationDiff[];
}

const MAX_DEPTH = 40;

// ------------------------------------------------------------ schema helpers

/** Resolve $refs and flatten allOf into a single object schema. */
function resolve(doc: AnyObject, schema: unknown, seen: Set<string> = new Set()): AnyObject {
  let s = schema;
  while (isPlainObject(s) && typeof s.$ref === "string") {
    if (seen.has(s.$ref)) return { $recursive: s.$ref };
    seen = new Set(seen).add(s.$ref);
    s = deref(doc, { $ref: s.$ref });
  }
  if (!isPlainObject(s)) return {};
  if (!Array.isArray(s.allOf)) return s;

  const merged: AnyObject = { ...s };
  delete merged.allOf;
  const props: AnyObject = { ...(isPlainObject(s.properties) ? s.properties : {}) };
  const required = new Set<string>(Array.isArray(s.required) ? (s.required as string[]) : []);
  for (const part of s.allOf) {
    const r = resolve(doc, part, seen);
    if (isPlainObject(r.properties)) Object.assign(props, r.properties);
    if (Array.isArray(r.required)) (r.required as string[]).forEach((k) => required.add(k));
    if (r.type !== undefined && merged.type === undefined) merged.type = r.type;
  }
  if (Object.keys(props).length) merged.properties = props;
  if (required.size) merged.required = [...required];
  return merged;
}

function typesOf(s: AnyObject): Set<string> | null {
  if (s.type === undefined) return null; // unconstrained
  const t = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
  return new Set(t);
}

function compareResponseSchema(
  oldDoc: AnyObject,
  newDoc: AnyObject,
  oldRaw: unknown,
  newRaw: unknown,
  where: string,
  path: string,
  out: SpecChange[],
  depth = 0,
  refPairs: ReadonlySet<string> = new Set(),
): void {
  if (depth > MAX_DEPTH) return;
  // Recursive schemas (a Node containing a Node): once we are comparing the
  // same pair of $refs again along this path, everything below repeats.
  const refA = isPlainObject(oldRaw) && typeof oldRaw.$ref === "string" ? oldRaw.$ref : "";
  const refB = isPlainObject(newRaw) && typeof newRaw.$ref === "string" ? newRaw.$ref : "";
  let pairs = refPairs;
  if (refA || refB) {
    const pair = `${refA}|${refB}`;
    if (refPairs.has(pair)) return;
    pairs = new Set(refPairs).add(pair);
  }
  const a = resolve(oldDoc, oldRaw);
  const b = resolve(newDoc, newRaw);
  if (a.$recursive || b.$recursive) return; // recursive structure: compared at its first occurrence
  const loc = `${where} ${path}`;

  // Types
  const ta = typesOf(a);
  const tb = typesOf(b);
  if (ta && !tb) {
    out.push({ severity: "breaking", kind: "type_unconstrained", location: loc, message: `${path}: type constraint removed (was ${[...ta].join(" | ")})` });
  } else if (ta && tb) {
    const added = [...tb].filter((t) => !ta.has(t));
    // integer → number is reported once, as a widening, not also as "no longer integer".
    const removed = [...ta].filter((t) => !tb.has(t) && !(t === "integer" && tb.has("number")));
    for (const t of added) {
      const widening = t === "number" && ta.has("integer");
      out.push({
        severity: "breaking",
        kind: t === "null" ? "became_nullable" : widening ? "integer_widened_to_number" : "type_added",
        location: loc,
        message: t === "null" ? `${path}: may now be null` : `${path}: may now be ${t} (was ${[...ta].join(" | ")})`,
      });
    }
    for (const t of removed) {
      out.push({ severity: "info", kind: "type_narrowed", location: loc, message: `${path}: no longer returned as ${t}` });
    }
  }

  // Enums
  if (Array.isArray(a.enum) || Array.isArray(b.enum)) {
    const ea = Array.isArray(a.enum) ? a.enum.map((v) => JSON.stringify(v)) : null;
    const eb = Array.isArray(b.enum) ? b.enum.map((v) => JSON.stringify(v)) : null;
    if (ea && !eb) out.push({ severity: "breaking", kind: "enum_removed", location: loc, message: `${path}: enum constraint removed; any value may now be returned` });
    if (ea && eb) {
      for (const v of eb.filter((x) => !ea.includes(x))) {
        out.push({ severity: "breaking", kind: "enum_value_added", location: loc, message: `${path}: new possible value ${v}` });
      }
      for (const v of ea.filter((x) => !eb.includes(x))) {
        out.push({ severity: "info", kind: "enum_value_removed", location: loc, message: `${path}: value ${v} no longer returned` });
      }
    }
  }

  if (a.format !== b.format && a.format !== undefined) {
    out.push({ severity: "warning", kind: "format_changed", location: loc, message: `${path}: format changed from ${String(a.format)} to ${String(b.format ?? "none")}` });
  }
  for (const k of ["oneOf", "anyOf"] as const) {
    if (JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)) {
      out.push({ severity: "warning", kind: "composition_changed", location: loc, message: `${path}: ${k} alternatives changed; review manually` });
    }
  }

  // Object properties
  const pa = isPlainObject(a.properties) ? a.properties : {};
  const pb = isPlainObject(b.properties) ? b.properties : {};
  const ra = new Set(Array.isArray(a.required) ? (a.required as string[]) : []);
  const rb = new Set(Array.isArray(b.required) ? (b.required as string[]) : []);
  for (const key of Object.keys(pa)) {
    const childPath = `${path}.${key}`;
    if (!(key in pb)) {
      out.push(
        ra.has(key)
          ? { severity: "breaking", kind: "property_removed", location: `${where} ${childPath}`, message: `${childPath}: required property removed` }
          : { severity: "warning", kind: "optional_property_removed", location: `${where} ${childPath}`, message: `${childPath}: optional property removed` },
      );
      continue;
    }
    if (ra.has(key) && !rb.has(key)) {
      out.push({ severity: "breaking", kind: "became_optional", location: `${where} ${childPath}`, message: `${childPath}: no longer guaranteed to be present` });
    } else if (!ra.has(key) && rb.has(key)) {
      out.push({ severity: "info", kind: "became_required", location: `${where} ${childPath}`, message: `${childPath}: now always present` });
    }
    compareResponseSchema(oldDoc, newDoc, pa[key], pb[key], where, childPath, out, depth + 1, pairs);
  }
  for (const key of Object.keys(pb)) {
    if (!(key in pa)) {
      out.push({ severity: "info", kind: "property_added", location: `${where} ${path}.${key}`, message: `${path}.${key}: new property` });
    }
  }

  // Arrays
  if (a.items !== undefined || b.items !== undefined) {
    compareResponseSchema(oldDoc, newDoc, a.items, b.items, where, `${path}[*]`, out, depth + 1, pairs);
  }
}

// --------------------------------------------------------- operation helpers

interface Param {
  key: string; // "query:limit"
  required: boolean;
}

function paramsOf(doc: AnyObject, pathItem: AnyObject, op: AnyObject): Map<string, Param> {
  const out = new Map<string, Param>();
  for (const list of [pathItem.parameters, op.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const p = deref(doc, raw);
      if (!isPlainObject(p) || typeof p.name !== "string" || typeof p.in !== "string") continue;
      const key = `${p.in}:${p.name}`;
      out.set(key, { key, required: p.in === "path" || p.required === true }); // operation-level overrides path-level
    }
  }
  return out;
}

function compareOperation(oldDoc: AnyObject, newDoc: AnyObject, path: string, method: string): SpecChange[] {
  const out: SpecChange[] = [];
  const oldItem = (oldDoc.paths as AnyObject)[path] as AnyObject;
  const newItem = (newDoc.paths as AnyObject)[path] as AnyObject;
  const oa = oldItem[method] as AnyObject;
  const ob = newItem[method] as AnyObject;

  // Request side
  const pa = paramsOf(oldDoc, oldItem, oa);
  const pb = paramsOf(newDoc, newItem, ob);
  for (const [key, p] of pb) {
    const before = pa.get(key);
    if (!before && p.required) out.push({ severity: "breaking", kind: "required_parameter_added", location: `request ${key}`, message: `new required parameter ${key}` });
    else if (!before) out.push({ severity: "info", kind: "parameter_added", location: `request ${key}`, message: `new optional parameter ${key}` });
    else if (!before.required && p.required) out.push({ severity: "breaking", kind: "parameter_became_required", location: `request ${key}`, message: `parameter ${key} is now required` });
  }
  for (const key of pa.keys()) {
    if (!pb.has(key)) out.push({ severity: "warning", kind: "parameter_removed", location: `request ${key}`, message: `parameter ${key} removed (clients still sending it may be rejected)` });
  }
  const rbA = deref(oldDoc, oa.requestBody);
  const rbB = deref(newDoc, ob.requestBody);
  if (isPlainObject(rbB) && rbB.required === true && !(isPlainObject(rbA) && rbA.required === true)) {
    out.push({ severity: "breaking", kind: "request_body_required", location: "request body", message: "request body is now required" });
  }

  // Responses
  const respA = deref(oldDoc, oa.responses);
  const respB = deref(newDoc, ob.responses);
  const ra = isPlainObject(respA) ? respA : {};
  const rb = isPlainObject(respB) ? respB : {};
  for (const code of Object.keys(ra)) {
    if (!(code in rb)) {
      const success = /^2/.test(code);
      out.push({
        severity: success ? "breaking" : "warning",
        kind: "response_removed",
        location: `response ${code}`,
        message: `response ${code} no longer documented`,
      });
      continue;
    }
    const a = deref(oldDoc, ra[code]);
    const b = deref(newDoc, rb[code]);
    if (!isPlainObject(a) || !isPlainObject(b)) continue;

    // headers
    const ha = deref(oldDoc, a.headers);
    const hb = deref(newDoc, b.headers);
    const hA = isPlainObject(ha) ? ha : {};
    const hB = isPlainObject(hb) ? hb : {};
    for (const name of Object.keys(hA)) {
      const before = deref(oldDoc, hA[name]);
      const after = name in hB ? deref(newDoc, hB[name]) : undefined;
      if (after === undefined) {
        out.push({ severity: "warning", kind: "response_header_removed", location: `response ${code} header ${name}`, message: `header ${name} no longer documented` });
      } else if (isPlainObject(before) && before.required === true && !(isPlainObject(after) && after.required === true)) {
        out.push({ severity: "breaking", kind: "response_header_optional", location: `response ${code} header ${name}`, message: `header ${name} is no longer guaranteed` });
      }
    }

    // content
    const ca = isPlainObject(a.content) ? a.content : {};
    const cb = isPlainObject(b.content) ? b.content : {};
    for (const media of Object.keys(ca)) {
      if (!(media in cb)) {
        out.push({ severity: /^2/.test(code) ? "breaking" : "warning", kind: "media_type_removed", location: `response ${code} ${media}`, message: `response ${code} no longer offers ${media}` });
        continue;
      }
      const ma = deref(oldDoc, ca[media]);
      const mb = deref(newDoc, cb[media]);
      if (isPlainObject(ma) && isPlainObject(mb) && (ma.schema !== undefined || mb.schema !== undefined)) {
        compareResponseSchema(oldDoc, newDoc, ma.schema, mb.schema, `response ${code} ${media}`, "$", out);
      }
    }
    for (const media of Object.keys(cb)) {
      if (!(media in ca)) out.push({ severity: "info", kind: "media_type_added", location: `response ${code} ${media}`, message: `response ${code} now also offers ${media}` });
    }
  }
  for (const code of Object.keys(rb)) {
    if (!(code in ra)) out.push({ severity: "info", kind: "response_added", location: `response ${code}`, message: `new documented response ${code}` });
  }
  return out;
}

function operationKeys(doc: AnyObject): Set<string> {
  const keys = new Set<string>();
  for (const [path, item] of Object.entries(doc.paths as AnyObject)) {
    if (!isPlainObject(item)) continue;
    for (const m of HTTP_METHODS) if (isPlainObject(item[m])) keys.add(`${m} ${path}`);
  }
  return keys;
}

export function diffSpecs(
  oldSpec: Pick<ParsedSpec, "document" | "openapiVersion">,
  newSpec: Pick<ParsedSpec, "document" | "openapiVersion">,
): SpecDiff {
  const oldDoc = normalisedDocument(oldSpec);
  const newDoc = normalisedDocument(newSpec);
  const ka = operationKeys(oldDoc);
  const kb = operationKeys(newDoc);
  const operations: OperationDiff[] = [];

  for (const key of [...new Set([...ka, ...kb])].sort()) {
    const [m, ...rest] = key.split(" ");
    const method = m!;
    const path = rest.join(" ");
    if (!kb.has(key)) {
      operations.push({ method: method.toUpperCase(), path, status: "removed", changes: [{ severity: "breaking", kind: "operation_removed", location: "operation", message: `${method.toUpperCase()} ${path} was removed` }] });
    } else if (!ka.has(key)) {
      operations.push({ method: method.toUpperCase(), path, status: "added", changes: [{ severity: "info", kind: "operation_added", location: "operation", message: `${method.toUpperCase()} ${path} was added` }] });
    } else {
      const changes = compareOperation(oldDoc, newDoc, path, method);
      if (changes.length) operations.push({ method: method.toUpperCase(), path, status: "changed", changes });
    }
  }

  const summary: Record<DiffSeverity, number> = { breaking: 0, warning: 0, info: 0 };
  for (const op of operations) for (const c of op.changes) summary[c.severity]++;
  return { summary, operations };
}
