import { jsonTypeOf, type JsonType } from "./jsonTypes.ts";
import { parsePath, pathMatchesPrefix, type PathSegment } from "./path.ts";

export interface SchemaNode {
  types: JsonType[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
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
    // Required only if present in every observed object.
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
  from?: string;
  to?: string;
  expectedTypes?: JsonType[];
  actualTypes?: JsonType[];
  outsideConsumerContract?: boolean;
}

export interface DiffOptions {
  ignorePaths?: readonly string[];
}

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
  // Seen only as null so far: the first real value isn't a break.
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

export function fingerprintChanges(changes: readonly SchemaChange[]): string {
  return changes
    .map((c) => `${c.kind}:${c.path}:${c.to ?? ""}:${(c.actualTypes ?? []).join("|")}`)
    .sort()
    .join("\n");
}

export function hasBreaking(changes: readonly SchemaChange[]): boolean {
  return changes.some((c) => c.severity === "breaking");
}

