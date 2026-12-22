import { httpRequest, RequestError, type HttpRequestOptions, type HttpResponse } from "./httpClient.ts";
import type { SsrfPolicy } from "../security/ssrf.ts";

export const DEFAULT_PROBE_URLS = ["https://www.cloudflare.com/cdn-cgi/trace", "https://www.google.com/generate_204"];

// Normally 100-250ms; a just-woken laptop took 1.4-1.7s.
export const PROBE_SLOW_MS = 1000;

export interface ProbeTarget {
  host: string;
  reachable: boolean;
  latencyMs: number | null;
  error: string | null;
}

export interface ProbeResult {
  checkedAt: string;
  reachable: boolean;
  slow: boolean;
  targets: ProbeTarget[];
}

export type ConnectivityProbe = () => Promise<ProbeResult>;

export interface ProbeOptions {
  urls: string[];
  policy: SsrfPolicy;
  timeoutMs?: number;
  cacheMs?: number;
  request?: (opts: HttpRequestOptions) => Promise<HttpResponse>;
  now?: () => number;
}

export function createConnectivityProbe(opts: ProbeOptions): ConnectivityProbe {
  const request = opts.request ?? httpRequest;
  const now = opts.now ?? Date.now;
  const cacheMs = opts.cacheMs ?? 30_000;
  const timeoutMs = opts.timeoutMs ?? 5000;
  let cached: { at: number; result: Promise<ProbeResult> } | null = null;

  const probeOne = async (url: string): Promise<ProbeTarget> => {
    const host = new URL(url).host;
    try {
      const res = await request({ url, method: "GET", timeoutMs, maxResponseBytes: 64 * 1024, maxRedirects: 0, policy: opts.policy });
      return { host, reachable: true, latencyMs: res.latencyMs, error: null };
    } catch (err) {
      const message = err instanceof RequestError || err instanceof Error ? err.message : "unknown error";
      return { host, reachable: false, latencyMs: null, error: message.slice(0, 200) };
    }
  };

  const run = async (): Promise<ProbeResult> => {
    const targets = await Promise.all(opts.urls.map(probeOne));
    const answered = targets.filter((t) => t.reachable);
    return {
      checkedAt: new Date(now()).toISOString(),
      reachable: answered.length > 0,
      slow: answered.length > 0 && answered.every((t) => (t.latencyMs ?? 0) > PROBE_SLOW_MS),
      targets,
    };
  };

  return () => {
    const t = now();
    if (cached && t - cached.at < cacheMs) return cached.result;
    const result = run();
    cached = { at: t, result };
    return result;
  };
}
