/**
 * Validation of monitor configuration supplied through the API.
 */
import { z } from "zod";
import { assertionListSchema } from "../contract/assertions.ts";
import { parsePath } from "../contract/path.ts";
import { isSensitiveHeaderName } from "../monitoring/httpClient.ts";

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
/** Headers the HTTP client controls; letting users set them invites request smuggling or confusion. */
const RESERVED_HEADERS = new Set([
  "host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive",
  "proxy-connection", "expect",
]);

export const headersSchema = z
  .record(z.string(), z.string().max(4096))
  .superRefine((headers, ctx) => {
    const entries = Object.entries(headers);
    if (entries.length > 30) ctx.addIssue({ code: "custom", message: "At most 30 headers are allowed" });
    for (const [name, value] of entries) {
      const lower = name.toLowerCase();
      if (!HEADER_NAME.test(name)) ctx.addIssue({ code: "custom", message: `Invalid header name "${name}"`, path: [name] });
      else if (RESERVED_HEADERS.has(lower)) ctx.addIssue({ code: "custom", message: `Header "${name}" is managed by ContractPulse and cannot be set`, path: [name] });
      else if (isSensitiveHeaderName(lower)) {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: `Header "${name}" looks like a credential. Configure it through "auth" so it is encrypted at rest and never returned by the API.`,
        });
      }
      if (/[\r\n\0]/.test(value)) ctx.addIssue({ code: "custom", message: `Header "${name}" contains illegal characters`, path: [name] });
    }
  });

export const authInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bearer"), token: z.string().min(1).max(8192) }),
  z.object({
    type: z.literal("header"),
    headerName: z.string().regex(HEADER_NAME, "Invalid header name").refine((h) => !RESERVED_HEADERS.has(h.toLowerCase()), "Reserved header"),
    value: z.string().min(1).max(8192),
  }),
  z.object({ type: z.literal("basic"), username: z.string().min(1).max(512), password: z.string().max(8192) }),
]);
export type AuthSecret = z.infer<typeof authInputSchema>;

/** The non-secret description of a monitor's auth, safe to return from the API. */
export interface AuthMeta {
  type: AuthSecret["type"];
  headerName?: string;
}

export function authMetaOf(secret: AuthSecret): AuthMeta {
  return secret.type === "header" ? { type: "header", headerName: secret.headerName } : { type: secret.type };
}

export function authHeadersOf(secret: AuthSecret): Record<string, string> {
  switch (secret.type) {
    case "bearer":
      return { authorization: `Bearer ${secret.token}` };
    case "header":
      return { [secret.headerName.toLowerCase()]: secret.value };
    case "basic":
      return { authorization: `Basic ${Buffer.from(`${secret.username}:${secret.password}`).toString("base64")}` };
  }
}

const ignorePath = z.string().max(300).refine((p) => {
  try {
    parsePath(p);
    return true;
  } catch {
    return false;
  }
}, "Invalid property path");

const extractSchema = z
  .discriminatedUnion("from", [
    z.object({ from: z.literal("body"), path: ignorePath, toHeader: z.string().regex(HEADER_NAME), prefix: z.string().max(50).default("") }).strict(),
    z.object({ from: z.literal("header"), name: z.string().regex(HEADER_NAME), toHeader: z.string().regex(HEADER_NAME), prefix: z.string().max(50).default("") }).strict(),
  ])
  .refine((e) => !RESERVED_HEADERS.has(e.toHeader.toLowerCase()), { message: "Cannot inject a reserved header" });

/**
 * Optional request run before each check (e.g. a login). Values extracted
 * from its response are injected as headers into the monitored request.
 * body and auth are secrets: encrypted at rest, never returned.
 */
export const setupStepInputSchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
    method: z.enum(["GET", "POST", "PUT", "PATCH"]).default("POST"),
    headers: headersSchema.default({}),
    body: z.unknown().nullable().default(null),
    auth: authInputSchema.nullable().default(null),
    extract: z.array(extractSchema).min(1).max(5),
  })
  .strict();
export type SetupStepInput = z.infer<typeof setupStepInputSchema>;
export type Extraction = SetupStepInput["extract"][number];

/** All fields optional — used for PATCH. Creation additionally requires name and url. */
export const monitorFieldsSchema = z.object({
  name: z.string().trim().min(1).max(200),
  url: z.string().trim().min(1).max(2048),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
  headers: headersSchema,
  /** Request body: a string, or any JSON value (which will be serialised and sent as application/json). */
  body: z.unknown().nullable(),
  auth: authInputSchema.nullable(),
  assertions: assertionListSchema,
  expectedStatusCodes: z.array(z.number().int().min(100).max(599)).min(1).max(20).nullable(),
  openapi: z
    .object({
      specId: z.number().int().positive(),
      method: z.string().min(1).max(10).transform((m) => m.toUpperCase()),
      path: z.string().min(1).max(2048),
    })
    .nullable(),
  driftDetection: z.boolean(),
  schemaIgnorePaths: z.array(ignorePath).max(50),
  /** Fields this monitor's client depends on (consumer-driven contract). Empty = whole response. */
  consumedPaths: z.array(ignorePath).max(100),
  setupStep: setupStepInputSchema.nullable(),
  baselineSamples: z.number().int().min(1).max(100),
  intervalSeconds: z.number().int().min(10).max(86_400),
  timeoutMs: z.number().int().min(100).max(60_000),
  followRedirects: z.boolean(),
  maxRetries: z.number().int().min(0).max(5),
  failureThreshold: z.number().int().min(1).max(20),
  recoveryThreshold: z.number().int().min(1).max(20),
  enabled: z.boolean(),
}).strict();

export const monitorPatchSchema = monitorFieldsSchema.partial();
export const monitorCreateSchema = monitorPatchSchema.required({ name: true, url: true });

export type MonitorPatch = z.infer<typeof monitorPatchSchema>;
export type MonitorCreate = z.infer<typeof monitorCreateSchema>;

export const MONITOR_DEFAULTS = {
  method: "GET",
  headers: {},
  body: null,
  auth: null,
  assertions: [],
  expectedStatusCodes: null,
  openapi: null,
  driftDetection: true,
  schemaIgnorePaths: [],
  consumedPaths: [],
  setupStep: null,
  baselineSamples: 5,
  intervalSeconds: 300,
  timeoutMs: 10_000,
  followRedirects: false,
  maxRetries: 1,
  failureThreshold: 1,
  recoveryThreshold: 1,
  enabled: true,
} as const satisfies Omit<z.infer<typeof monitorFieldsSchema>, "name" | "url">;

/** Normalise a body value for storage: strings as-is, JSON values serialised. */
export function serialiseBody(body: unknown): { body: string | null; isJson: boolean } {
  if (body === null || body === undefined) return { body: null, isJson: false };
  if (typeof body === "string") return { body, isJson: false };
  const s = JSON.stringify(body);
  if (s.length > 64 * 1024) throw new Error("Request body must be at most 64KB");
  return { body: s, isJson: true };
}
