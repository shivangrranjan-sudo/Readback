/**
 * "Is it me or them?", part 1: is OUR internet working?
 *
 * When a check fails to reach an API, the cause is either on their side (the
 * server or its network) or on ours (the machine Readback runs on lost its
 * connection, its DNS broke, the laptop's Wi-Fi dropped). To tell them apart
 * we ask a couple of unrelated, highly available reference sites at the same
 * moment. If none of them answer either, the problem is almost certainly
 * local; if they answer normally, our connection is fine.
 *
 * Any HTTP response counts as "reachable": we only test the network path, not
 * whether the reference site is healthy. Two different providers are used so
 * one provider's own outage can't make us blame our network.
 *
 * Results are cached briefly and shared: when the connection drops, every
 * monitor fails within the same minute, and they should all reuse one probe
 * rather than each sending its own.
 */
import { httpRequest, RequestError, type HttpRequestOptions, type HttpResponse } from "./httpClient.ts";
import type { SsrfPolicy } from "../security/ssrf.ts";

export const DEFAULT_PROBE_URLS = ["https://www.cloudflare.com/cdn-cgi/trace", "https://www.google.com/generate_204"];

/**
 * A reference site that took longer than this to answer counts as "slow".
 * They normally answer in 100-250 ms; on a laptop that has just woken up
 * they took 1.4-1.7 s, which is clearly slow and must count as such.
 */
export const PROBE_SLOW_MS = 1000;

export interface ProbeTarget {
  /** Host only: enough to say what was asked, nothing more. */
  host: string;
  reachable: boolean;
  latencyMs: number | null;
  error: string | null;
}

export interface ProbeResult {
  checkedAt: string;
  /** At least one reference site answered. */
  reachable: boolean;
  /** Every site that answered took longer than PROBE_SLOW_MS. */
  slow: boolean;
  targets: ProbeTarget[];
}

export type ConnectivityProbe = () => Promise<ProbeResult>;

export interface ProbeOptions {
  urls: string[];
  policy: SsrfPolicy;
  timeoutMs?: number;
  /** How long one result is reused (default 30 s). */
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
