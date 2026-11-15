/**
 * Outbound HTTP client used for monitor checks and webhook delivery.
 *
 * Built on node:http/https rather than fetch because we need control that
 * fetch doesn't expose: a custom DNS lookup (SSRF enforcement at connect
 * time), a hard response-size cap applied *after* decompression (zip bombs),
 * manual redirect handling with per-hop validation, and per-phase timing
 * (DNS, connect, TLS, server wait, download) for "is it me or them?".
 */
import http from "node:http";
import net from "node:net";
import https from "node:https";
import zlib from "node:zlib";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import {
  BlockedDestinationError,
  assertUrlAllowed,
  createSafeLookup,
  validateMonitorUrl,
  type SsrfPolicy,
} from "../security/ssrf.ts";

export type RequestErrorKind =
  | "timeout"
  | "network_error"
  | "blocked"
  | "response_too_large"
  | "redirect_error";

/** The steps of one HTTP exchange, in order. */
export type RequestPhase = "dns" | "connect" | "tls" | "wait" | "download";

/**
 * Where the time went in one request (the final one, after redirects), in ms.
 * A phase that didn't happen is null: no DNS for an IP address, no TLS for
 * plain HTTP, and nothing after the phase a request failed in.
 *   dns       resolving the host name
 *   connect   opening the TCP connection
 *   tls       the HTTPS handshake
 *   wait      from sending the request to the first response byte (server think time)
 *   download  receiving the rest of the response
 */
export interface PhaseTimings {
  dnsMs: number | null;
  connectMs: number | null;
  tlsMs: number | null;
  waitMs: number | null;
  downloadMs: number | null;
  /** The phase the request was in when it failed; null if it completed. */
  failedDuring: RequestPhase | null;
}

export class RequestError extends Error {
  readonly kind: RequestErrorKind;
  /** Set when the failure happened on the wire (not for "blocked" before connecting). */
  readonly timings: PhaseTimings | null;
  constructor(kind: RequestErrorKind, message: string, timings: PhaseTimings | null = null) {
    super(message);
    this.kind = kind;
    this.timings = timings;
  }
}

export interface HttpRequestOptions {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string | null;
  timeoutMs: number;
  maxResponseBytes: number;
  /** 0 disables redirect following: the 3xx response is returned as-is. */
  maxRedirects: number;
  policy: SsrfPolicy;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  finalUrl: string;
  redirects: string[];
  /** Total time including redirects, ms. */
  latencyMs: number;
  /** Time to first response byte of the final request, ms. */
  ttfbMs: number;
  /** Phase breakdown of the final request. */
  timings: PhaseTimings;
}

const USER_AGENT = "Readback/1.0 (API contract monitor)";
/** Headers that must not survive a redirect to a different origin. */
const CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "cookie"];

export async function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  const started = performance.now();
  const deadline = started + opts.timeoutMs;
  const redirects: string[] = [];

  let url = validateMonitorUrl(opts.url);
  let method = opts.method.toUpperCase();
  let body = opts.body ?? null;
  let headers: Record<string, string> = { ...(opts.headers ?? {}) };
  // Extra credential headers the user configured (e.g. X-Api-Key) are also
  // origin-bound; remember which ones to strip on cross-origin redirects.
  const sensitive = new Set([...CREDENTIAL_HEADERS, ...Object.keys(headers).map((h) => h.toLowerCase()).filter(isSensitiveHeaderName)]);
  const originalOrigin = url.origin;

  for (;;) {
    const res = await singleRequest(url, method, headers, body, opts, deadline);
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location && opts.maxRedirects > 0) {
      if (redirects.length >= opts.maxRedirects) {
        throw new RequestError("redirect_error", `Too many redirects (limit ${opts.maxRedirects})`);
      }
      let next: URL;
      try {
        next = validateMonitorUrl(new URL(location, url).toString());
      } catch (err) {
        throw new RequestError("redirect_error", `Unsafe redirect to ${location}: ${(err as Error).message}`);
      }
      if (url.protocol === "https:" && next.protocol === "http:") {
        throw new RequestError("redirect_error", `Refusing to follow HTTPS→HTTP downgrade redirect to ${next.origin}`);
      }
      if (next.origin !== originalOrigin) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !sensitive.has(k.toLowerCase())));
      }
      // 303 always, and 301/302 for non-GET (matching browsers) become GET without a body.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD")) {
        method = "GET";
        body = null;
      }
      redirects.push(next.toString());
      url = next;
      continue;
    }
    return { ...res, finalUrl: url.toString(), redirects, latencyMs: Math.round(performance.now() - started) };
  }
}

export function isSensitiveHeaderName(name: string): boolean {
  const n = name.toLowerCase();
  return (
    CREDENTIAL_HEADERS.includes(n) ||
    /(^|[-_])(api[-_]?key|token|secret|password|passwd|auth|session|signature|credential)s?($|[-_])/.test(n) ||
    n === "x-api-key" ||
    n === "apikey"
  );
}

function singleRequest(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | null,
  opts: HttpRequestOptions,
  deadline: number,
): Promise<Omit<HttpResponse, "finalUrl" | "redirects" | "latencyMs">> {
  try {
    assertUrlAllowed(url, opts.policy);
  } catch (err) {
    return Promise.reject(new RequestError("blocked", (err as Error).message));
  }

  const remaining = deadline - performance.now();
  if (remaining <= 0) return Promise.reject(new RequestError("timeout", `Request timed out after ${opts.timeoutMs} ms`));

  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const secure = url.protocol === "https:";
  const transport = secure ? https : http;
  const start = performance.now();
  // Moments (performance.now()) at which each phase ended. Every check opens
  // a fresh socket (agent: false), so these events fire for every request.
  const marks: PhaseMarks = {};
  const needsDns = net.isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0;
  const timings = (): PhaseTimings => phaseTimings(start, marks, needsDns, secure);
  const during = (): string => {
    const phase = timings().failedDuring;
    return phase ? ` ${PHASE_WORDS[phase]}` : "";
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: RequestError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      reject(err);
    };

    const req = transport.request(
      url,
      {
        method,
        headers: {
          "user-agent": USER_AGENT,
          accept: "application/json, */*;q=0.5",
          "accept-encoding": "gzip, deflate, br",
          ...headers,
          ...(body !== null ? { "content-length": String(Buffer.byteLength(body)) } : {}),
        },
        lookup: createSafeLookup(opts.policy, port) as unknown as typeof import("node:dns").lookup,
        // Don't pool connections across checks: each check gets a fresh
        // lookup + connect, so SSRF enforcement always runs.
        agent: false,
      },
      (res) => {
        marks.firstByte = performance.now();
        const ttfbMs = Math.round(marks.firstByte - start);
        const status = res.statusCode ?? 0;
        const resHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        }

        let stream: Readable = res;
        const encoding = (resHeaders["content-encoding"] ?? "").trim().toLowerCase();
        if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
        else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
        else if (encoding === "br") stream = res.pipe(zlib.createBrotliDecompress());

        const chunks: Buffer[] = [];
        let size = 0;
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxResponseBytes) {
            stream.destroy();
            fail(new RequestError("response_too_large", `Response body exceeded ${opts.maxResponseBytes} bytes`, timings()));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          marks.end = performance.now();
          resolve({ status, headers: resHeaders, body: Buffer.concat(chunks), ttfbMs, timings: timings() });
        });
        stream.on("error", (err) => fail(new RequestError("network_error", `Error reading response: ${err.message}`, timings())));
      },
    );

    req.on("socket", (socket) => {
      // "lookup" also fires when the lookup FAILED (with the error as its first
      // argument); only a successful one ends the DNS phase.
      socket.on("lookup", (err: Error | null) => {
        if (!err) marks.lookup ??= performance.now();
      });
      socket.once("connect", () => (marks.connect ??= performance.now()));
      if (secure) socket.once("secureConnect", () => (marks.tls ??= performance.now()));
    });

    const timer = setTimeout(
      () => fail(new RequestError("timeout", `Request timed out after ${opts.timeoutMs} ms${during()}`, timings())),
      remaining,
    );

    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err instanceof BlockedDestinationError) return fail(new RequestError("blocked", err.message));
      fail(new RequestError("network_error", describeNetworkError(err, url), timings()));
    });

    if (body !== null) req.write(body);
    req.end();
  });
}

interface PhaseMarks {
  lookup?: number;
  connect?: number;
  tls?: number;
  firstByte?: number;
  end?: number;
}

const PHASE_WORDS: Record<RequestPhase, string> = {
  dns: "while looking up the host name",
  connect: "while connecting",
  tls: "during the TLS handshake",
  wait: "waiting for the server to respond",
  download: "while receiving the response",
};

/** Turn the phase end-marks of one request into durations, and find the phase it stopped in. */
export function phaseTimings(start: number, marks: PhaseMarks, needsDns: boolean, secure: boolean): PhaseTimings {
  const ms = (from: number | undefined, to: number | undefined) =>
    from === undefined || to === undefined ? null : Math.max(0, Math.round(to - from));
  // Each phase starts where the previous one ended.
  const dnsEnd = needsDns ? marks.lookup : start;
  const connected = marks.connect;
  const handshaken = secure ? marks.tls : connected;
  let failedDuring: RequestPhase | null = null;
  if (marks.end === undefined) {
    if (dnsEnd === undefined) failedDuring = "dns";
    else if (connected === undefined) failedDuring = "connect";
    else if (handshaken === undefined) failedDuring = "tls";
    else if (marks.firstByte === undefined) failedDuring = "wait";
    else failedDuring = "download";
  }
  return {
    dnsMs: needsDns ? ms(start, dnsEnd) : null,
    connectMs: ms(dnsEnd, connected),
    tlsMs: secure ? ms(connected, handshaken) : null,
    waitMs: ms(handshaken, marks.firstByte),
    downloadMs: ms(marks.firstByte, marks.end),
    failedDuring,
  };
}

function describeNetworkError(err: NodeJS.ErrnoException, url: URL): string {
  switch (err.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `DNS lookup failed for ${url.hostname}`;
    case "ECONNREFUSED":
      return `Connection refused by ${url.host}`;
    case "ECONNRESET":
      return `Connection reset by ${url.host}`;
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return `Host ${url.host} is unreachable`;
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return `TLS certificate error for ${url.host}: ${err.code}`;
    default:
      return err.message || "Network error";
  }
}
