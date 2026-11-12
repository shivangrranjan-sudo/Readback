/**
 * User-defined assertions: per-monitor expectations evaluated against each
 * check's response. Assertions are data (stored as JSON on the monitor), so
 * their shape is validated with zod when a monitor is created or updated, and
 * evaluation is a pure function — easy to unit test and reason about.
 */
import { z } from "zod";
import { parsePath, resolvePath } from "./path.ts";
import { jsonTypeOf, preview } from "./jsonTypes.ts";

const scalar = z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]);
const pathString = z.string().min(1).max(300).refine(
  (p) => {
    try {
      parsePath(p);
      return true;
    } catch {
      return false;
    }
  },
  { message: "Invalid property path (supported syntax: a.b, a[0].b, a[*].b, $)" },
);

export const ASSERTION_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;

const bodyAssertion = z.discriminatedUnion("operator", [
  z.object({ target: z.literal("body"), path: pathString, operator: z.literal("exists") }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.literal("notExists") }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.literal("type"), expected: z.enum(ASSERTION_TYPES) }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.literal("equals"), expected: scalar }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.literal("notEquals"), expected: scalar }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.literal("oneOf"), expected: z.array(scalar).min(1).max(50) }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.enum(["gt", "gte", "lt", "lte"]), expected: z.number() }),
  z.object({ target: z.literal("body"), path: pathString, operator: z.enum(["minLength", "maxLength"]), expected: z.number().int().min(0) }),
]);

const statusAssertion = z.discriminatedUnion("operator", [
  z.object({ target: z.literal("status"), operator: z.literal("equals"), expected: z.number().int().min(100).max(599) }),
  z.object({ target: z.literal("status"), operator: z.literal("oneOf"), expected: z.array(z.number().int().min(100).max(599)).min(1).max(20) }),
]);

const headerName = z.string().min(1).max(100).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "Invalid header name");
const headerAssertion = z.discriminatedUnion("operator", [
  z.object({ target: z.literal("header"), name: headerName, operator: z.literal("exists") }),
  z.object({ target: z.literal("header"), name: headerName, operator: z.literal("equals"), expected: z.string().max(1000) }),
  z.object({ target: z.literal("header"), name: headerName, operator: z.literal("contains"), expected: z.string().min(1).max(1000) }),
]);

const latencyAssertion = z.object({
  target: z.literal("latency"),
  operator: z.enum(["lt", "lte"]),
  expected: z.number().int().positive().max(600_000),
});

/** Accepts the legacy `{path, operator, expected}` form by defaulting target to "body". */
export const assertionSchema = z.preprocess(
  (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) && !("target" in raw) ? { ...raw, target: "body" } : raw),
  z.union([bodyAssertion, statusAssertion, headerAssertion, latencyAssertion]),
);

export const assertionListSchema = z.array(assertionSchema).max(50);

export type Assertion = z.infer<typeof assertionSchema>;

export interface AssertionContext {
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  /** Parsed JSON body; undefined when the response had no JSON body. */
  body: unknown;
  latencyMs: number;
}

export interface AssertionResult {
  index: number;
  target: Assertion["target"];
  /** Human-readable summary, e.g. "$.user.id type number". */
  description: string;
  operator: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
  /** Present on failure. */
  message: string | null;
}

const MAX_REPORTED_FAILURES = 5;

export function evaluateAssertions(assertions: readonly Assertion[], ctx: AssertionContext): AssertionResult[] {
  return assertions.map((a, index) => evaluateOne(a, index, ctx));
}

function evaluateOne(a: Assertion, index: number, ctx: AssertionContext): AssertionResult {
  switch (a.target) {
    case "status":
      return evaluateStatus(a, index, ctx.status);
    case "header":
      return evaluateHeader(a, index, ctx.headers);
    case "latency": {
      const passed = a.operator === "lt" ? ctx.latencyMs < a.expected : ctx.latencyMs <= a.expected;
      const op = a.operator === "lt" ? "<" : "<=";
      return result(index, a, `latency ${op} ${a.expected}ms`, ctx.latencyMs, passed,
        `latency: expected ${op} ${a.expected}ms, received ${ctx.latencyMs}ms`);
    }
    case "body":
      return evaluateBody(a, index, ctx.body);
  }
}

function result(
  index: number,
  a: Assertion,
  description: string,
  actual: unknown,
  passed: boolean,
  failureMessage: string,
): AssertionResult {
  return {
    index,
    target: a.target,
    description,
    operator: a.operator,
    expected: "expected" in a ? a.expected : null,
    actual,
    passed,
    message: passed ? null : failureMessage,
  };
}

function evaluateStatus(a: Extract<Assertion, { target: "status" }>, index: number, status: number): AssertionResult {
  if (a.operator === "equals") {
    return result(index, a, `status equals ${a.expected}`, status, status === a.expected,
      `status: expected ${a.expected}, received ${status}`);
  }
  return result(index, a, `status one of [${a.expected.join(", ")}]`, status, a.expected.includes(status),
    `status: expected one of [${a.expected.join(", ")}], received ${status}`);
}

function evaluateHeader(
  a: Extract<Assertion, { target: "header" }>,
  index: number,
  headers: Record<string, string>,
): AssertionResult {
  const name = a.name.toLowerCase();
  const actual = Object.hasOwn(headers, name) ? headers[name] : undefined;
  const label = `header ${a.name}`;
  if (actual === undefined) {
    return result(index, a, `${label} ${a.operator}`, null, false, `${label}: required header missing`);
  }
  switch (a.operator) {
    case "exists":
      return result(index, a, `${label} exists`, actual, true, "");
    case "equals":
      return result(index, a, `${label} equals ${preview(a.expected)}`, actual, actual === a.expected,
        `${label}: expected ${preview(a.expected)}, received ${preview(actual)}`);
    case "contains":
      return result(index, a, `${label} contains ${preview(a.expected)}`, actual, actual.includes(a.expected),
        `${label}: expected to contain ${preview(a.expected)}, received ${preview(actual)}`);
  }
}

type BodyAssertion = Extract<Assertion, { target: "body" }>;

function describeBody(a: BodyAssertion): string {
  const path = a.path.startsWith("$") ? a.path : `$.${a.path}`;
  return "expected" in a ? `${path} ${a.operator} ${preview(a.expected)}` : `${path} ${a.operator}`;
}

/**
 * Check one resolved value. Returns null on success or a failure message
 * (without the path prefix) on failure.
 */
function checkValue(a: BodyAssertion, found: boolean, value: unknown): string | null {
  if (a.operator === "notExists") return found ? `expected property to be absent, received ${preview(value)}` : null;
  if (!found) return "required property missing";

  const actualType = jsonTypeOf(value);
  switch (a.operator) {
    case "exists":
      return null;
    case "type": {
      const ok = a.expected === "integer" ? Number.isInteger(value) : actualType === a.expected;
      return ok ? null : `expected ${a.expected}, received ${actualType}`;
    }
    case "equals":
      return value === a.expected ? null : `expected ${preview(a.expected)}, received ${preview(value)}`;
    case "notEquals":
      return value !== a.expected ? null : `expected value other than ${preview(a.expected)}`;
    case "oneOf":
      return a.expected.some((e) => e === value) ? null : `expected one of ${preview(a.expected)}, received ${preview(value)}`;
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof value !== "number") return `expected number for comparison, received ${actualType}`;
      const ok =
        a.operator === "gt" ? value > a.expected
        : a.operator === "gte" ? value >= a.expected
        : a.operator === "lt" ? value < a.expected
        : value <= a.expected;
      const sym = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[a.operator];
      return ok ? null : `expected ${sym} ${a.expected}, received ${value}`;
    }
    case "minLength":
    case "maxLength": {
      if (typeof value !== "string" && !Array.isArray(value)) return `expected string or array, received ${actualType}`;
      const len = value.length;
      const ok = a.operator === "minLength" ? len >= a.expected : len <= a.expected;
      return ok ? null : `expected length ${a.operator === "minLength" ? ">=" : "<="} ${a.expected}, received ${len}`;
    }
  }
}

function evaluateBody(a: BodyAssertion, index: number, body: unknown): AssertionResult {
  const description = describeBody(a);
  if (body === undefined) {
    return result(index, a, description, null, false, `${description}: response has no JSON body`);
  }

  const matches = resolvePath(body, parsePath(a.path));
  // A wildcard over an empty array matches nothing. We treat that as a failure
  // for every operator except notExists: an assertion that silently checks
  // nothing is a false negative waiting to happen.
  if (matches.length === 0) {
    const passed = a.operator === "notExists";
    return result(index, a, description, null, passed, `${description}: path matched no values`);
  }

  const failures: { path: string; actual: unknown; message: string }[] = [];
  for (const m of matches) {
    const msg = checkValue(a, m.found, m.value);
    if (msg) failures.push({ path: m.path, actual: summarizeActual(a, m.found, m.value), message: `${m.path}: ${msg}` });
  }

  if (failures.length === 0) {
    const first = matches[0]!;
    return result(index, a, description, summarizeActual(a, first.found, first.value), true, "");
  }

  const shown = failures.slice(0, MAX_REPORTED_FAILURES).map((f) => f.message);
  const more = failures.length > MAX_REPORTED_FAILURES ? ` (and ${failures.length - MAX_REPORTED_FAILURES} more)` : "";
  return result(index, a, description, failures[0]!.actual, false, shown.join("; ") + more);
}

/** What we store as "actual": a type name for type checks, otherwise a bounded value. */
function summarizeActual(a: BodyAssertion, found: boolean, value: unknown): unknown {
  if (!found) return null;
  if (a.operator === "type") return jsonTypeOf(value);
  if (typeof value === "string") return value.length > 200 ? `${value.slice(0, 199)}…` : value;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  return `<${jsonTypeOf(value)}>`;
}
