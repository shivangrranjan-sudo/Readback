import type { Database } from "./db/database.ts";
import type { Logger } from "./lib/logger.ts";
import type { KeyRing } from "./security/secrets.ts";
import type { SsrfPolicy } from "./security/ssrf.ts";
import type { HttpRequestOptions, HttpResponse } from "./monitoring/httpClient.ts";
import type { IncidentAnalyzer } from "./ai/analysis.ts";
import type { ConnectivityProbe } from "./monitoring/connectivity.ts";

export interface AppContext {
  db: Database;
  keyRing: KeyRing;
  policy: SsrfPolicy;
  logger: Logger;
  maxResponseBytes: number;
  httpRequest?: (opts: HttpRequestOptions) => Promise<HttpResponse>;
  analyzer?: IncidentAnalyzer;
  connectivity?: ConnectivityProbe;
  holdLocalFailures?: boolean;
}
