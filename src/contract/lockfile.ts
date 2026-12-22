import { z } from "zod";
import { isSensitiveHeaderName } from "../monitoring/httpClient.ts";
import { parsePath } from "./path.ts";
import type { SchemaNode } from "./schemaInference.ts";

export const LOCKFILE_VERSION = 1;
export const DEFAULT_LOCKFILE = "readback.lock.json";

export interface LockEntry {
  name: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  expectStatus?: number[];
  ignorePaths?: string[];
  consumedPaths?: string[];
  setup?: LockSetup;
  samples: number;
  schema: SchemaNode;
}

export type LockExtraction =
  | { from: "body"; path: string; toHeader: string; prefix?: string }
  | { from: "header"; name: string; toHeader: string; prefix?: string };

export interface LockSetup {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  extract: LockExtraction[];
}

export interface Lockfile {
  lockfileVersion: typeof LOCKFILE_VERSION;
  apis: Record<string, LockEntry>;
}

export class LockfileError extends Error {}

export const KEY_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const emptyLockfile = (): Lockfile => ({ lockfileVersion: LOCKFILE_VERSION, apis: {} });

export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "api";
}

export const envPrefixOf = (key: string) => key.replace(/-/g, "_").toUpperCase();

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const hasEnvRef = (s: string) => /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(s);

const SENSITIVE_PARAMS = new Set(["key", "appid", "app_id", "app_key", "access_token", "sig", "client_secret"]);
export const isSensitiveParamName = (name: string) => SENSITIVE_PARAMS.has(name.toLowerCase()) || isSensitiveHeaderName(name);

function rawQueryParams(url: string): { name: string; value: string }[] {
  const q = url.indexOf("?");
  if (q < 0) return [];
  const query = url.slice(q + 1).split("#")[0]!;
  return query
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      const name = decodeURIComponentSafe(i < 0 ? pair : pair.slice(0, i));
      return { name, value: i < 0 ? "" : pair.slice(i + 1) };
    });
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

function bodySecrets(body: string | undefined): string[] {
  if (!body || hasEnvRef(body) && !/[{[]/.test(body.replace(ENV_REF, ""))) return [];
  const found: string[] = [];
  const walk = (v: unknown, where: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (typeof x === "string" && x && isSensitiveParamName(k) && !hasEnvRef(x)) found.push(`${where}.${k}`);
        else walk(x, `${where}.${k}`);
      }
    }
  };
  try {
    walk(JSON.parse(body), "$");
    return found;
  } catch {
    // Not JSON, try form encoding.
  }
  if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(body)) {
    for (const pair of body.split("&")) {
      const i = pair.indexOf("=");
      const name = decodeURIComponentSafe(pair.slice(0, i));
      const value = pair.slice(i + 1);
      if (value && isSensitiveParamName(name) && !hasEnvRef(value)) found.push(name);
    }
  }
  return found;
}

function requestSecrets(req: { url: string; headers?: Record<string, string>; body?: string }, label: string): string[] {
  const problems: string[] = [];
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    if (isSensitiveHeaderName(name) && !hasEnvRef(value)) {
      const example = name.toLowerCase() === "authorization" ? "Bearer ${MY_API_TOKEN}" : "${MY_API_KEY}";
      problems.push(`${label}header "${name}" holds a credential; write it as an environment reference, e.g. "${name}: ${example}"`);
    }
  }
  for (const p of rawQueryParams(req.url)) {
    if (p.value && isSensitiveParamName(p.name) && !hasEnvRef(p.value)) {
      problems.push(`${label}query parameter "${p.name}" holds a credential; write it as ${p.name}=\${MY_API_KEY}`);
    }
  }
  for (const field of bodySecrets(req.body)) {
    problems.push(`${label}body field "${field}" holds a credential; write it as an environment reference, e.g. "\${MY_PASSWORD}"`);
  }
  return problems;
}

export function literalSecrets(entry: Pick<LockEntry, "url" | "headers" | "body" | "setup">): string[] {
  return [...requestSecrets(entry, ""), ...(entry.setup ? requestSecrets(entry.setup, "login step ") : [])];
}

export function placeholderSecretParams(url: string, prefix: string): { url: string; vars: string[] } {
  const vars: string[] = [];
  const q = url.indexOf("?");
  if (q < 0) return { url, vars };
  const hashAt = url.indexOf("#", q);
  const query = url.slice(q + 1, hashAt < 0 ? undefined : hashAt);
  const rewritten = query
    .split("&")
    .map((pair) => {
      const i = pair.indexOf("=");
      if (i < 0) return pair;
      const name = decodeURIComponentSafe(pair.slice(0, i));
      const value = pair.slice(i + 1);
      if (!value || !isSensitiveParamName(name) || hasEnvRef(value)) return pair;
      const v = `${prefix}_${name.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}`;
      vars.push(v);
      return `${pair.slice(0, i)}=\${${v}}`;
    })
    .join("&");
  return { url: `${url.slice(0, q + 1)}${rewritten}${hashAt < 0 ? "" : url.slice(hashAt)}`, vars };
}

export function envVarsOf(entry: Pick<LockEntry, "url" | "headers" | "body" | "setup">): string[] {
  const names = new Set<string>();
  const s0 = entry.setup;
  const texts = [entry.url, entry.body ?? "", ...Object.values(entry.headers ?? {})];
  if (s0) texts.push(s0.url, s0.body ?? "", ...Object.values(s0.headers ?? {}));
  for (const s of texts) {
    for (const m of s.matchAll(ENV_REF)) names.add(m[1]!);
  }
  return [...names].sort();
}

export function resolveEnv(text: string, env: Record<string, string | undefined>): string {
  return text.replace(ENV_REF, (_, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") throw new LockfileError(`environment variable ${name} is not set`);
    return v;
  });
}

const JSON_TYPES = ["string", "number", "boolean", "object", "array", "null"] as const;

const schemaNodeSchema: z.ZodType<SchemaNode> = z.lazy(() =>
  z
    .object({
      types: z.array(z.enum(JSON_TYPES)),
      properties: z.record(z.string(), schemaNodeSchema).optional(),
      required: z.array(z.string()).optional(),
      items: schemaNodeSchema.optional(),
    })
    .strict(),
);

const pathList = z
  .array(z.string().min(1).max(500))
  .max(100)
  .superRefine((paths, ctx) => {
    for (const p of paths) {
      try {
        parsePath(p);
      } catch (err) {
        ctx.addIssue({ code: "custom", message: `invalid path "${p}": ${(err as Error).message}` });
      }
    }
  });

const headerMap = z.record(
  z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/, "invalid header name"),
  z.string().max(4096).regex(/^[^\r\n\0]*$/, "header value contains illegal characters"),
);
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/, "invalid header name");
const methodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const urlSchema = z.string().min(1).max(4096).regex(/^https?:\/\//i, "url must start with http:// or https://");

const setupSchema = z
  .object({
    method: methodSchema,
    url: urlSchema,
    headers: headerMap.optional(),
    body: z.string().max(1_000_000).optional(),
    extract: z
      .array(
        z.discriminatedUnion("from", [
          z.object({ from: z.literal("body"), path: z.string().min(1).max(500), toHeader: headerName, prefix: z.string().max(50).optional() }).strict(),
          z.object({ from: z.literal("header"), name: headerName, toHeader: headerName, prefix: z.string().max(50).optional() }).strict(),
        ]),
      )
      .min(1)
      .max(10)
      .superRefine((list, ctx) => {
        for (const e of list) {
          if (e.from !== "body") continue;
          try {
            parsePath(e.path);
          } catch (err) {
            ctx.addIssue({ code: "custom", message: `invalid path "${e.path}": ${(err as Error).message}` });
          }
        }
      }),
  })
  .strict();

const entrySchema = z
  .object({
    name: z.string().min(1).max(200),
    method: methodSchema,
    url: urlSchema,
    headers: headerMap.optional(),
    body: z.string().max(1_000_000).optional(),
    expectStatus: z.array(z.number().int().min(100).max(599)).min(1).max(20).optional(),
    ignorePaths: pathList.optional(),
    consumedPaths: pathList.optional(),
    setup: setupSchema.optional(),
    samples: z.number().int().min(1),
    schema: schemaNodeSchema,
  })
  .strict();

const fileSchema = z
  .object({
    lockfileVersion: z.literal(LOCKFILE_VERSION),
    apis: z.record(z.string(), entrySchema),
  })
  .strict()
  .superRefine((file, ctx) => {
    for (const key of Object.keys(file.apis)) {
      if (!KEY_PATTERN.test(key)) ctx.addIssue({ code: "custom", path: ["apis", key], message: "keys must be lowercase words joined by hyphens, like github-users" });
    }
  });

export function parseLockfile(text: string, file = DEFAULT_LOCKFILE): Lockfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new LockfileError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof raw === "object" && raw !== null && "lockfileVersion" in raw && raw.lockfileVersion !== LOCKFILE_VERSION) {
    throw new LockfileError(`${file} has lockfileVersion ${String(raw.lockfileVersion)}; this Readback reads version ${LOCKFILE_VERSION}`);
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new LockfileError(`${file} is not a valid lockfile${where}: ${issue.message}`);
  }
  const lock = parsed.data as Lockfile;
  for (const [key, entry] of Object.entries(lock.apis)) {
    const secrets = literalSecrets(entry);
    if (secrets.length > 0) throw new LockfileError(`${file}: "${key}" ${secrets[0]}`);
  }
  return lock;
}

export function canonicalSchema(node: SchemaNode): SchemaNode {
  const out: SchemaNode = { types: [...new Set(node.types)].sort() };
  if (node.required) out.required = [...new Set(node.required)].sort();
  if (node.properties) {
    out.properties = {};
    for (const k of Object.keys(node.properties).sort()) out.properties[k] = canonicalSchema(node.properties[k]!);
  }
  if (node.items) out.items = canonicalSchema(node.items);
  return out;
}

function canonicalEntry(e: LockEntry): LockEntry {
  const headers = Object.entries(e.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return {
    name: e.name,
    method: e.method,
    url: e.url,
    ...(headers.length > 0 ? { headers: Object.fromEntries(headers) } : {}),
    ...(e.body !== undefined ? { body: e.body } : {}),
    ...(e.expectStatus?.length ? { expectStatus: [...e.expectStatus].sort((a, b) => a - b) } : {}),
    ...(e.ignorePaths?.length ? { ignorePaths: [...e.ignorePaths].sort() } : {}),
    ...(e.consumedPaths?.length ? { consumedPaths: [...e.consumedPaths].sort() } : {}),
    ...(e.setup ? { setup: canonicalSetup(e.setup) } : {}),
    samples: e.samples,
    schema: canonicalSchema(e.schema),
  };
}

function canonicalSetup(s: LockSetup): LockSetup {
  const headers = Object.entries(s.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return {
    method: s.method,
    url: s.url,
    ...(headers.length > 0 ? { headers: Object.fromEntries(headers) } : {}),
    ...(s.body !== undefined ? { body: s.body } : {}),
    extract: s.extract.map((e) =>
      e.from === "body"
        ? { from: "body" as const, path: e.path, toHeader: e.toHeader, ...(e.prefix ? { prefix: e.prefix } : {}) }
        : { from: "header" as const, name: e.name, toHeader: e.toHeader, ...(e.prefix ? { prefix: e.prefix } : {}) },
    ),
  };
}

function stringifyCompact(value: unknown, indent = ""): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const inner = indent + "  ";
    if (value.every((v) => v === null || typeof v !== "object")) {
      const line = `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
      return line.length <= 80 ? line : `[\n${value.map((v) => inner + JSON.stringify(v)).join(",\n")}\n${indent}]`;
    }
    return `[\n${value.map((v) => inner + stringifyCompact(v, inner)).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    const flat = entries.every(([, v]) => v === null || typeof v !== "object" || (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")));
    if (flat) {
      const line = `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${stringifyCompact(v)}`).join(", ")} }`;
      if (line.length <= 80) return line;
    }
    const inner = indent + "  ";
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${stringifyCompact(v, inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

export function serializeLockfile(lock: Lockfile): string {
  const apis: Record<string, LockEntry> = {};
  for (const key of Object.keys(lock.apis).sort()) apis[key] = canonicalEntry(lock.apis[key]!);
  return `${stringifyCompact({ lockfileVersion: LOCKFILE_VERSION, apis })}\n`;
}
