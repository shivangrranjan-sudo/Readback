/**
 * Property-path syntax used by assertions and schema-ignore rules.
 *
 * This is deliberately a small, well-defined subset of JSONPath rather than a
 * full implementation:
 *
 *   $                 the whole response body
 *   user.name         nested property
 *   $.user.name       same, with an explicit root
 *   items[0].id       array index
 *   items[*].id       every element of an array (wildcard)
 *
 * Property names must match /^[A-Za-z_][A-Za-z0-9_-]*$/. Names that could be
 * used for prototype pollution (__proto__, constructor, prototype) are rejected.
 */

export type PathSegment =
  | { kind: "property"; name: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" };

export interface ResolvedValue {
  /** Concrete location, e.g. "$.items[2].id". */
  path: string;
  found: boolean;
  value: unknown;
}

const PROPERTY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PATH_LENGTH = 300;
const MAX_INDEX = 100_000;

export class PathSyntaxError extends Error {}

export function parsePath(input: string): PathSegment[] {
  if (typeof input !== "string") throw new PathSyntaxError("Path must be a string");
  if (input.length > MAX_PATH_LENGTH) throw new PathSyntaxError("Path is too long");

  let rest = input.trim();
  if (rest === "$" || rest === "") return [];
  if (rest.startsWith("$.")) rest = rest.slice(2);
  else if (rest.startsWith("$[")) rest = rest.slice(1);

  const segments: PathSegment[] = [];
  // Split on dots that separate properties; brackets attach to the preceding name.
  const parts = rest.split(".");
  for (const [i, part] of parts.entries()) {
    if (part === "") throw new PathSyntaxError(`Invalid path "${input}": empty segment`);
    const match = /^([^[\]]*)((?:\[[^\]]*\])*)$/.exec(part);
    if (!match) throw new PathSyntaxError(`Invalid path "${input}": malformed brackets`);
    const [, name = "", brackets = ""] = match;

    if (name !== "") {
      if (!PROPERTY_RE.test(name)) {
        throw new PathSyntaxError(`Invalid path "${input}": illegal property name "${name}"`);
      }
      if (FORBIDDEN.has(name)) {
        throw new PathSyntaxError(`Invalid path "${input}": property name "${name}" is not allowed`);
      }
      segments.push({ kind: "property", name });
    } else if (brackets === "" || i > 0) {
      // A bare "[0]" is only meaningful at the root (a top-level array).
      throw new PathSyntaxError(`Invalid path "${input}": empty segment`);
    }

    for (const b of brackets.match(/\[[^\]]*\]/g) ?? []) {
      const inner = b.slice(1, -1);
      if (inner === "*") segments.push({ kind: "wildcard" });
      else if (/^\d+$/.test(inner) && Number(inner) <= MAX_INDEX) {
        segments.push({ kind: "index", index: Number(inner) });
      } else {
        throw new PathSyntaxError(`Invalid path "${input}": bad index "${inner}"`);
      }
    }
  }
  return segments;
}

export function formatPath(segments: readonly PathSegment[]): string {
  let out = "$";
  for (const s of segments) {
    if (s.kind === "property") out += `.${s.name}`;
    else if (s.kind === "index") out += `[${s.index}]`;
    else out += "[*]";
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Resolve a path against a JSON value. Wildcards fan out, so the result can
 * contain zero, one or many values. A missing property yields a single
 * `found: false` entry at the point where resolution stopped.
 */
export function resolvePath(root: unknown, segments: readonly PathSegment[]): ResolvedValue[] {
  let current: ResolvedValue[] = [{ path: "$", found: true, value: root }];

  for (const seg of segments) {
    const next: ResolvedValue[] = [];
    for (const item of current) {
      if (!item.found) {
        next.push(item);
        continue;
      }
      const v = item.value;
      if (seg.kind === "property") {
        const path = `${item.path}.${seg.name}`;
        if (isPlainObject(v) && Object.hasOwn(v, seg.name)) next.push({ path, found: true, value: v[seg.name] });
        else next.push({ path, found: false, value: undefined });
      } else if (seg.kind === "index") {
        const path = `${item.path}[${seg.index}]`;
        if (Array.isArray(v) && seg.index < v.length) next.push({ path, found: true, value: v[seg.index] });
        else next.push({ path, found: false, value: undefined });
      } else {
        if (Array.isArray(v)) {
          v.forEach((el, i) => next.push({ path: `${item.path}[${i}]`, found: true, value: el }));
        } else {
          next.push({ path: `${item.path}[*]`, found: false, value: undefined });
        }
      }
    }
    current = next;
  }
  return current;
}

/**
 * Do two paths overlap, i.e. is one an ancestor of (or equal to) the other?
 * Array indices are treated as wildcards, so "$.items[3].id" overlaps
 * "items[*].id". Used for consumer-driven contracts: a change at "$.address"
 * affects a consumer of "address.city", and a change at "$.address.city.zip"
 * affects it too, but "$.address.postcode" does not.
 */
export function pathsOverlap(concretePath: string, pattern: readonly PathSegment[]): boolean {
  const norm = (p: string) => p.replace(/\[(?:\d+|\*)\]/g, "[*]");
  const a = norm(concretePath);
  const b = norm(formatPath(pattern));
  const isPrefix = (x: string, y: string) => y === x || y.startsWith(x + ".") || y.startsWith(x + "[");
  return isPrefix(a, b) || isPrefix(b, a);
}

/** Does `concretePath` (e.g. "$.items[3].meta.ts") match an ignore pattern ("items[*].meta")? */
export function pathMatchesPrefix(concretePath: string, pattern: readonly PathSegment[]): boolean {
  const formatted = formatPath(pattern);
  // Convert pattern to a regex where [*] matches any index and the pattern
  // matches the path itself or anything nested beneath it.
  const escaped = formatted
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\[\\\*\\\]/g, "\\[(?:\\d+|\\*)\\]");
  return new RegExp(`^${escaped}(?:$|[.[])`).test(concretePath);
}
