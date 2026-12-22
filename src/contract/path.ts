export type PathSegment =
  | { kind: "property"; name: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" };

export interface ResolvedValue {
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
      // A bare "[0]" is only valid at the root.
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

export function pathsOverlap(concretePath: string, pattern: readonly PathSegment[]): boolean {
  const norm = (p: string) => p.replace(/\[(?:\d+|\*)\]/g, "[*]");
  const a = norm(concretePath);
  const b = norm(formatPath(pattern));
  const isPrefix = (x: string, y: string) => y === x || y.startsWith(x + ".") || y.startsWith(x + "[");
  return isPrefix(a, b) || isPrefix(b, a);
}

export function pathMatchesPrefix(concretePath: string, pattern: readonly PathSegment[]): boolean {
  const formatted = formatPath(pattern);
  const escaped = formatted
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\[\\\*\\\]/g, "\\[(?:\\d+|\\*)\\]");
  return new RegExp(`^${escaped}(?:$|[.[])`).test(concretePath);
}
