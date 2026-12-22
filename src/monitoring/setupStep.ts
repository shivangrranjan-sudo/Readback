import { parsePath, resolvePath } from "../contract/path.ts";
import type { AuthSecret, Extraction } from "../monitors/monitorInput.ts";
import type { SsrfPolicy } from "../security/ssrf.ts";
import type { HttpRequestOptions, HttpResponse } from "./httpClient.ts";
import { RequestError } from "./httpClient.ts";

export interface SetupStepPublic {
  url: string;
  method: string;
  headers: Record<string, string>;
  extract: Extraction[];
}

export interface SetupStepSecret {
  body: string | null;
  bodyIsJson: boolean;
  auth: AuthSecret | null;
}

export interface SetupStepRuntime extends SetupStepPublic {
  body: string | null;
  authHeaders: Record<string, string>;
}

export class SetupStepError extends Error {}

function valueAsString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

// Throws SetupStepError; messages never include extracted values.
export async function runSetupStep(
  step: SetupStepRuntime,
  deps: { request: (o: HttpRequestOptions) => Promise<HttpResponse>; policy: SsrfPolicy; timeoutMs: number; maxResponseBytes: number },
): Promise<Record<string, string>> {
  let res: HttpResponse;
  try {
    res = await deps.request({
      url: step.url,
      method: step.method,
      headers: { ...step.headers, ...step.authHeaders },
      body: step.body,
      timeoutMs: deps.timeoutMs,
      maxResponseBytes: Math.min(deps.maxResponseBytes, 256 * 1024),
      maxRedirects: 0,
      policy: deps.policy,
    });
  } catch (err) {
    const why = err instanceof RequestError ? `${err.kind}: ${err.message}` : "request failed";
    throw new SetupStepError(`Setup step ${step.method} failed (${why})`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new SetupStepError(`Setup step returned HTTP ${res.status}`);
  }

  let parsed: unknown;
  const needsBody = step.extract.some((e) => e.from === "body");
  if (needsBody) {
    try {
      parsed = JSON.parse(res.body.toString("utf8"));
    } catch {
      throw new SetupStepError("Setup step response is not valid JSON");
    }
  }

  const headers: Record<string, string> = {};
  for (const e of step.extract) {
    let value: string | null = null;
    if (e.from === "body") {
      const [match] = resolvePath(parsed, parsePath(e.path));
      value = match?.found ? valueAsString(match.value) : null;
      if (value === null) throw new SetupStepError(`Setup step response has no usable value at ${e.path.startsWith("$") ? e.path : `$.${e.path}`}`);
    } else {
      value = res.headers[e.name.toLowerCase()] ?? null;
      if (value === null) throw new SetupStepError(`Setup step response is missing header ${e.name}`);
    }
    if (/[\r\n\0]/.test(value)) throw new SetupStepError("Extracted value contains illegal header characters");
    headers[e.toHeader.toLowerCase()] = `${e.prefix}${value}`;
  }
  return headers;
}
