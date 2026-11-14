/**
 * Schema inference and drift detection for APIs without an OpenAPI spec.
 *
 * We infer a compact structural schema from observed responses. During a
 * learning period, observations are *merged* (union of types, intersection of
 * required keys) so legitimate variation — optional fields, nullable fields,
 * union types — is captured before we start judging responses. After that the
 * baseline is frozen; every later response is diffed against it, and changes
 * are only folded back in when a person explicitly accepts them.
 *
 * Only structure is stored, never values, so baselines contain no response data.
 */
import { jsonTypeOf, type JsonType } from "./jsonTypes.ts";
import { parsePath, pathMatchesPrefix, type PathSegment } from "./path.ts";

export interface SchemaNode {
  /** Sorted set of observed JSON types. "null" here means the field is nullable. */
  types: JsonType[];
  /** Present when "object" is in types. */
  properties?: Record<string, SchemaNode>;
  /** Keys present in every observed object at this location. */
  required?: string[];
  /** Present when "array" is in types and at least one element has been seen. */
  items?: SchemaNode;
}

const MAX_DEPTH = 32;
const MAX_ARRAY_SAMPLE = 50;
const MAX_PROPERTIES = 500;

const sortedUnique = <T extends string>(xs: Iterable<T>): T[] => [...new Set(xs)].sort();

export function inferSchema(value: unknown, depth = 0): SchemaNode {
  const t = jsonTypeOf(value);
  if (t === "undefined") return { types: [] };
  const node: SchemaNode = { types: [t] };
  if (depth >= MAX_DEPTH) return node;

  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).slice(0, MAX_PROPERTIES);
    node.properties = {};
    for (const k of keys) node.properties[k] = inferSchema(obj[k], depth + 1);
    node.required = [...keys].sort();
  } else if (t === "array") {
    // Arrays are treated as homogeneous collections: element schemas are merged.
    // We sample a bounded number of elements to keep large lists cheap.
    const arr = value as unknown[];
    let items: SchemaNode | undefined;
    for (const el of arr.slice(0, MAX_ARRAY_SAMPLE)) {
      const s = inferSchema(el, depth + 1);
      items = items ? mergeSchemas(items, s) : s;
    }
    if (items) node.items = items;
  }
  return node;
}

/** Combine two schemas so the result accepts everything either accepted. */
export function mergeSchemas(a: SchemaNode, b: SchemaNode): SchemaNode {
  const out: SchemaNode = { types: sortedUnique([...a.types, ...b.types]) };

  if (a.properties || b.properties) {
    const props: Record<string, SchemaNode> = {};
    const keys = sortedUnique([...Object.keys(a.properties ?? {}), ...Object.keys(b.properties ?? {})]);
    for (const k of keys) {
      const pa = a.properties?.[k];
      const pb = b.properties?.[k];
      props[k] = pa && pb ? mergeSchemas(pa, pb) : (pa ?? pb)!;
    }
    out.properties = props;
    // A key is required only if it was present in every observed object. If
    // only one side ever saw an object, its required list stands.
    if (a.required && b.required) out.required = a.required.filter((k) => b.required!.includes(k));
    else out.required = [...(a.required ?? b.required ?? [])];
  }

  if (a.items && b.items) out.items = mergeSchemas(a.items, b.items);
  else if (a.items || b.items) out.items = a.items ?? b.items;

  return out;
}

export type ChangeKind =
  | "property_removed"
  | "property_added"
  | "property_renamed"
  | "type_changed"
  | "became_nullable"
  | "array_items_changed";

export type ChangeSeverity = "breaking" | "non_breaking";

export interface SchemaChange {
  kind: ChangeKind;
  severity: ChangeSeverity;
  path: string;
  message: string;
  /** For renames: the old and new property paths. */
  from?: string;
  to?: string;
  expectedTypes?: JsonType[];
  actualTypes?: JsonType[];
  /** Set when the change is outside the monitor's consumed paths (downgraded to non-breaking). */
  outsideConsumerContract?: boolean;
}

export interface DiffOptions {
  /** Paths (assertion path syntax) whose subtree is excluded from drift detection. */
  ignorePaths?: readonly string[];
}

/**
 * Compare an observed response schema (from a single response) against the
 * baseline. Missing optional properties and values that fall within an
 * already-observed union are not changes.
 */
export function diffSchemas(baseline: SchemaNode, observed: SchemaNode, options: DiffOptions = {}): SchemaChange[] {
  const ignore: PathSegment[][] = (options.ignorePaths ?? []).map((p) => parsePath(p));
  const changes: SchemaChange[] = [];
  walk(baseline, observed, "$", changes, 0);
  const kept = changes.filter((c) => !ignore.some((pattern) => pathMatchesPrefix(c.path, pattern)));
  return detectRenames(kept);
}

function walk(base: SchemaNode, obs: SchemaNode, path: string, out: SchemaChange[], depth: number): void {
  if (depth > MAX_DEPTH || obs.types.length === 0) return;

  const unexpected = obs.types.filter((t) => !base.types.includes(t));
  // A field only ever seen as null has no known type yet (think `bio` on a user
  // who never wrote one). Its first real value is information, not a break.
  if (unexpected.length > 0 && base.types.length === 1 && base.types[0] === "null") {
    out.push({
      kind: "type_changed",
      severity: "non_breaking",
      path,
      message: `${path}: previously only seen as null, now ${obs.types.join(" | ")}`,
      expectedTypes: base.types,
      actualTypes: obs.types,
    });
    return;
  }
  if (unexpected.length > 0) {
    const onlyNull = unexpected.length === 1 && unexpected[0] === "null";
    out.push({
      kind: onlyNull ? "became_nullable" : "type_changed",
      severity: "breaking",
      path,
      message: onlyNull
        ? `${path}: received null, but the baseline never saw null (expected ${base.types.join(" | ")})`
        : `${path}: expected ${base.types.join(" | ")}, received ${obs.types.join(" | ")}`,
      expectedTypes: base.types,
      actualTypes: obs.types,
    });
    // Structure under a changed type is not comparable.
    return;
  }

  if (obs.types.includes("object") && base.properties && obs.properties) {
    const required = new Set(base.required ?? []);
    for (const key of Object.keys(base.properties)) {
      const childPath = `${path}.${key}`;
      const obsChild = obs.properties[key];
      if (!obsChild) {
        if (required.has(key)) {
          out.push({
            kind: "property_removed",
            severity: "breaking",
            path: childPath,
            message: `${childPath}: required property missing`,
            expectedTypes: base.properties[key]!.types,
          });
        }
        continue;
      }
      walk(base.properties[key]!, obsChild, childPath, out, depth + 1);
    }
    for (const key of Object.keys(obs.properties)) {
      if (!Object.hasOwn(base.properties, key)) {
        const childPath = `${path}.${key}`;
        out.push({
          kind: "property_added",
          severity: "non_breaking",
          path: childPath,
          message: `${childPath}: new property not present in baseline`,
          actualTypes: obs.properties[key]!.types,
        });
      }
    }
  }

  if (obs.types.includes("array") && obs.items) {
    if (base.items) walk(base.items, obs.items, `${path}[*]`, out, depth + 1);
    // If the baseline only ever saw empty arrays we have nothing to compare with.
  }
}

/**
 * Heuristic: a required property that disappeared and a new property that
 * appeared under the same parent with the same type is most likely a rename.
 * We only pair them when the match is unambiguous (exactly one candidate on
 * each side for that type), and we label it as a rename while keeping the
 * old/new paths so a reviewer can judge.
 */
function detectRenames(changes: SchemaChange[]): SchemaChange[] {
  const parentOf = (p: string) => p.slice(0, p.lastIndexOf("."));
  const typeKey = (c: SchemaChange) => (c.expectedTypes ?? c.actualTypes ?? []).join("|");

  const removed = changes.filter((c) => c.kind === "property_removed");
  const added = changes.filter((c) => c.kind === "property_added");
  const consumed = new Set<SchemaChange>();
  const renames: SchemaChange[] = [];

  for (const r of removed) {
    const sameParent = (c: SchemaChange) => parentOf(c.path) === parentOf(r.path) && typeKey(c) === typeKey(r);
    const candidates = added.filter((a) => !consumed.has(a) && sameParent(a));
    const competingRemovals = removed.filter((x) => !consumed.has(x) && sameParent(x));
    if (candidates.length === 1 && competingRemovals.length === 1) {
      const a = candidates[0]!;
      consumed.add(a).add(r);
      renames.push({
        kind: "property_renamed",
        severity: "breaking",
        path: r.path,
        from: r.path,
        to: a.path,
        message: `${r.path}: property appears to have been renamed to ${a.path}`,
        expectedTypes: r.expectedTypes,
        actualTypes: a.actualTypes,
      });
    }
  }
  return [...changes.filter((c) => !consumed.has(c)), ...renames].sort((x, y) => x.path.localeCompare(y.path));
}

/** Stable identity for a set of changes, used to deduplicate drift events. */
export function fingerprintChanges(changes: readonly SchemaChange[]): string {
  return changes
    .map((c) => `${c.kind}:${c.path}:${c.to ?? ""}:${(c.actualTypes ?? []).join("|")}`)
    .sort()
    .join("\n");
}

export function hasBreaking(changes: readonly SchemaChange[]): boolean {
  return changes.some((c) => c.severity === "breaking");
}

