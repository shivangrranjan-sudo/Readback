/**
 * Environment-driven configuration, validated once at startup so a
 * misconfiguration fails fast with a clear message instead of at first use.
 */
import { z } from "zod";
import { parseKeyRing, type KeyRing } from "./security/secrets.ts";
import { DEFAULT_PROBE_URLS } from "./monitoring/connectivity.ts";

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");
const csv = z.string().default("").transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  API_TOKEN: z.string().min(16, "API_TOKEN must be at least 16 characters"),
  CREDENTIALS_ENCRYPTION_KEYS: z.string().min(1, "CREDENTIALS_ENCRYPTION_KEYS is required"),
  SSRF_ALLOWED_HOSTS: csv,
  RUN_WORKER: bool.default(true),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  WORKER_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  CHECK_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  MAX_RESPONSE_BYTES: z.coerce.number().int().min(1024).max(50 * 1024 * 1024).default(1024 * 1024),
  AI_ANALYSIS_ENABLED: bool.default(false),
  AI_MODEL: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  CORS_ORIGIN: z.string().default(""),
  PUBLIC_STATUS_PAGE: bool.default(false),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  // Unset: the defaults. "none" (or empty): no reference-site checks.
  CONNECTIVITY_PROBE_URLS: z.string().optional(),
  HOLD_ALERTS_WHEN_LOCAL: bool.default(false),
});

export interface AppConfig {
  env: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  apiToken: string;
  keyRing: KeyRing;
  ssrfAllowedHosts: string[];
  runWorker: boolean;
  workerConcurrency: number;
  workerPollMs: number;
  maxResponseBytes: number;
  checkRetentionDays: number;
  aiAnalysisEnabled: boolean;
  aiModel: string | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
  corsOrigin: string;
  publicStatusPage: boolean;
  trustProxyHops: number;
  /** Reference sites for "is it me or them?" (empty = disabled). */
  connectivityProbeUrls: string[];
  /** Failures blamed on our own connection don't open incidents (default off). */
  holdAlertsWhenLocal: boolean;
}

function parseProbeUrls(raw: string | undefined): string[] {
  if (raw === undefined) return DEFAULT_PROBE_URLS;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "none") return [];
  const urls = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  for (const u of urls) {
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      throw new Error(`Invalid configuration:\nCONNECTIVITY_PROBE_URLS: "${u}" is not a URL`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`Invalid configuration:\nCONNECTIVITY_PROBE_URLS: "${u}" must be http or https`);
    }
  }
  return urls;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  if (e.NODE_ENV === "production" && e.SSRF_ALLOWED_HOSTS.length > 0) {
    // Not fatal — someone may genuinely need it — but it must be a conscious choice.
    console.warn("WARNING: SSRF_ALLOWED_HOSTS is set in production; these hosts bypass private-address protection.");
  }
  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    apiToken: e.API_TOKEN,
    keyRing: parseKeyRing(e.CREDENTIALS_ENCRYPTION_KEYS),
    ssrfAllowedHosts: e.SSRF_ALLOWED_HOSTS,
    runWorker: e.RUN_WORKER,
    workerConcurrency: e.WORKER_CONCURRENCY,
    workerPollMs: e.WORKER_POLL_MS,
    maxResponseBytes: e.MAX_RESPONSE_BYTES,
    checkRetentionDays: e.CHECK_RETENTION_DAYS,
    aiAnalysisEnabled: e.AI_ANALYSIS_ENABLED,
    aiModel: e.AI_MODEL,
    logLevel: e.LOG_LEVEL,
    corsOrigin: e.CORS_ORIGIN,
    publicStatusPage: e.PUBLIC_STATUS_PAGE,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    connectivityProbeUrls: parseProbeUrls(e.CONNECTIVITY_PROBE_URLS),
    holdAlertsWhenLocal: e.HOLD_ALERTS_WHEN_LOCAL,
  };
}
