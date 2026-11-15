import type { Database } from "./db/database.ts";
import type { Logger } from "./lib/logger.ts";
import type { KeyRing } from "./security/secrets.ts";
import type { SsrfPolicy } from "./security/ssrf.ts";
import type { HttpRequestOptions, HttpResponse } from "./monitoring/httpClient.ts";
import type { IncidentAnalyzer } from "./ai/analysis.ts";
import type { ConnectivityProbe } from "./monitoring/connectivity.ts";

/**
 * Everything the services need, passed explicitly (no module-level singletons)
 * so tests can build an isolated context with an in-memory database, a fake
 * HTTP client or a fixed SSRF policy.
 */
export interface AppContext {
  db: Database;
  keyRing: KeyRing;
  policy: SsrfPolicy;
  logger: Logger;
  maxResponseBytes: number;
  /** Override outbound HTTP (tests). Defaults to the SSRF-safe client. */
  httpRequest?: (opts: HttpRequestOptions) => Promise<HttpResponse>;
  /** Optional AI incident analysis. Absent = feature disabled. */
  analyzer?: IncidentAnalyzer;
  /** Reference-site check for "is it me or them?". Absent = no reference checks. */
  connectivity?: ConnectivityProbe;
  /**
   * Don't let a failure whose likely cause is OUR connection ("local") count
   * towards incidents and alerts. Off by default: verdicts are advisory until
   * real observations show they can be trusted (D24).
   */
  holdLocalFailures?: boolean;
}
