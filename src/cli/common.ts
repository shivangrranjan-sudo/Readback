/** Pieces shared by the CLI commands: I/O seam, exit codes, argument helpers. */
import type { HttpRequestOptions, HttpResponse } from "../monitoring/httpClient.ts";

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  readFile: (path: string) => string;
  /** Needed by commands that write files (lock, types). */
  writeFile?: (path: string, text: string) => void;
  /** Environment for `${NAME}` references and tokens. */
  env?: Record<string, string | undefined>;
  /** Override outbound HTTP to monitored APIs (tests). */
  request?: (opts: HttpRequestOptions) => Promise<HttpResponse>;
  /** Override calls to a Readback server (tests). */
  fetch?: typeof fetch;
}

export const EXIT_OK = 0;
export const EXIT_CONTRACT_BROKEN = 1;
export const EXIT_USAGE = 2;

/** A problem with how the command was invoked or with its input files: exit code 2. */
export class UsageError extends Error {}

export function parseHeaders(raw: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const h of raw) {
    const i = h.indexOf(":");
    if (i <= 0) throw new UsageError(`--header must look like "Name: value" (got "${h}")`);
    const value = h.slice(i + 1).trim();
    if (/[\r\n\0]/.test(value)) throw new UsageError(`--header "${h.slice(0, i)}" contains illegal characters`);
    headers[h.slice(0, i).trim().toLowerCase()] = value;
  }
  return headers;
}

export function parseTimeout(raw: string | undefined): number {
  const timeoutMs = Number(raw ?? "10000");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) throw new UsageError("--timeout must be 100-120000 (ms)");
  return timeoutMs;
}

export function parseStatusList(raw: string | undefined): number[] | null {
  if (!raw) return null;
  const codes = raw.split(",").map((s) => Number(s.trim()));
  if (codes.some((n) => !Number.isInteger(n) || n < 100 || n > 599)) throw new UsageError("--expect-status must be status codes like 200,201");
  return codes;
}

export function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T {
  if (!value || !allowed.includes(value as T)) throw new UsageError(`${flag} must be ${allowed.join(", ").replace(/, ([^,]*)$/, " or $1")}`);
  return value as T;
}

/** A JSON request body gets a JSON content type unless one was given. */
export function withBodyContentType(headers: Record<string, string>, body: string | null | undefined): Record<string, string> {
  if (body == null || headers["content-type"]) return headers;
  try {
    JSON.parse(body);
    return { ...headers, "content-type": "application/json" };
  } catch {
    return headers;
  }
}
