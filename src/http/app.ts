import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import type { AppContext } from "../context.ts";
import { AppError } from "../lib/errors.ts";
import { redactString } from "../lib/logger.ts";
import { metrics } from "../lib/metrics.ts";
import { renderMetrics } from "./metricsEndpoint.ts";
import { createRateLimiter } from "./rateLimit.ts";
import { createEventHub } from "./events.ts";
import { buildStatusPage, cached } from "../status/statusPage.ts";
import { monitorRoutes } from "./routes/monitors.ts";
import { incidentRoutes, maintenanceRoutes, notificationRoutes, specRoutes } from "./routes/other.ts";

export interface AppOptions {
  apiToken: string;
  corsOrigin?: string;
  /** Directory with the built dashboard (web/dist). Served at / when present. */
  staticDir?: string;
  /** Wrong tokens allowed per address per window before a lockout (default 10 per minute). */
  authFailureLimit?: number;
  authFailureWindowMs?: number;
  /**
   * Number of reverse proxies in front of the API. 0 (default) = use the
   * socket address. Set it only when a proxy you control sets
   * X-Forwarded-For; otherwise clients could spoof their address.
   */
  trustProxyHops?: number;
  /** Serve the unauthenticated, read-only status page data at /public/status. */
  publicStatusPage?: boolean;
  /** How often the live-update stream looks for changes (default 2000 ms). */
  liveUpdateIntervalMs?: number;
}

/**
 * The dashboard loads only its own scripts and talks only to its own origin,
 * so even if an attacker managed to inject markup it could not load or call
 * anything external. 'unsafe-inline' is needed for styles only (React sets
 * style attributes); inline scripts stay forbidden.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Constant-time comparison of bearer tokens (hash first so lengths always match). */
function tokenMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function createApp(ctx: AppContext, options: AppOptions): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", options.trustProxyHops && options.trustProxyHops > 0 ? options.trustProxyHops : false);

  app.use((req, res, next) => {
    const id = randomUUID();
    res.setHeader("x-request-id", id);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
    const started = Date.now();
    res.on("finish", () => {
      metrics.httpRequests.inc({ method: req.method, status: `${Math.floor(res.statusCode / 100)}xx` });
      // A live-update stream stays open for minutes by design; it would distort the latency histogram.
      if (req.path !== "/api/events") metrics.httpDuration.observe((Date.now() - started) / 1000);
      ctx.logger.info("http request", {
        requestId: id,
        method: req.method,
        // Paths only — query strings may contain secrets.
        path: redactString(req.path),
        status: res.statusCode,
        durationMs: Date.now() - started,
      });
    });
    next();
  });

  if (options.corsOrigin) {
    app.use("/api", (req, res, next) => {
      res.setHeader("access-control-allow-origin", options.corsOrigin!);
      res.setHeader("vary", "origin");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
      res.setHeader("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
      if (req.method === "OPTIONS") return void res.status(204).end();
      next();
    });
  }

  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "Readback" });
  });

  app.get("/ready", async (_req, res) => {
    try {
      await ctx.db.query("SELECT 1");
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });

  // Everything under /api (and /metrics) requires the API token.
  // Brute-force brake: an address that keeps presenting wrong tokens is
  // locked out for the rest of the window (see rateLimit.ts).
  const authFailures = createRateLimiter({
    limit: options.authFailureLimit ?? 10,
    windowMs: options.authFailureWindowMs ?? 60_000,
  });
  const requireToken = (req: Request, res: Response, next: NextFunction) => {
    const client = req.ip ?? "unknown";
    const wait = authFailures.blockedFor(client);
    if (wait > 0) {
      res.setHeader("retry-after", String(wait));
      return void res.status(429).json({ error: { code: "too_many_attempts", message: `Too many failed sign-in attempts. Try again in ${wait}s.` } });
    }
    const header = req.get("authorization") ?? "";
    const match = /^Bearer (.+)$/.exec(header);
    if (!match || !tokenMatches(match[1]!, options.apiToken)) {
      // A request with no credentials at all is not a guess; only count wrong tokens.
      if (match && authFailures.hit(client)) ctx.logger.warn("address locked out after repeated invalid API tokens", { client });
      res.setHeader("www-authenticate", 'Bearer realm="readback"');
      return void res.status(401).json({ error: { code: "unauthorized", message: "Missing or invalid API token" } });
    }
    next();
  };
  app.use("/api", requireToken);

  // Public status page data: opt-in, minimal and cached (see statusPage.ts).
  const statusPage = cached(() => buildStatusPage(ctx.db), 10_000);
  app.get("/public/status", async (_req, res) => {
    if (!options.publicStatusPage) {
      return void res.status(404).json({ error: { code: "not_found", message: "The public status page is not enabled" } });
    }
    res.setHeader("cache-control", "public, max-age=10");
    res.json(await statusPage());
  });

  // Live updates for the dashboard (Server-Sent Events).
  const events = createEventHub(ctx, { intervalMs: options.liveUpdateIntervalMs });
  app.locals.closeStreams = () => events.close();
  app.get("/api/events", events.handler);

  // Prometheus scrape endpoint (send the API token as a bearer credential).
  app.get("/metrics", requireToken, async (_req, res) => {
    res.type("text/plain; version=0.0.4").send(await renderMetrics(ctx));
  });

  app.use("/api", monitorRoutes(ctx));
  app.use("/api", specRoutes(ctx));
  app.use("/api", incidentRoutes(ctx));
  app.use("/api", notificationRoutes(ctx));
  app.use("/api", maintenanceRoutes(ctx));

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "Route not found" } });
  });

  if (options.staticDir && existsSync(options.staticDir)) {
    app.use(express.static(options.staticDir, { index: "index.html" }));
    // SPA fallback
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(options.staticDir!, "index.html")));
  }

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      return void res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { type?: string; status?: number; code?: string };
    // Constraint violations that slipped past service-level checks (e.g. a
    // concurrent request) are conflicts, not server errors.
    if (e?.code === "23503" || e?.code === "23505") {
      return void res.status(409).json({ error: { code: "conflict", message: "The request conflicts with existing data" } });
    }
    if (e?.type === "entity.parse.failed") {
      return void res.status(400).json({ error: { code: "invalid_json", message: "Request body is not valid JSON" } });
    }
    if (e?.type === "entity.too.large") {
      return void res.status(413).json({ error: { code: "payload_too_large", message: "Request body too large" } });
    }
    ctx.logger.error("unhandled error", { error: err, path: req.path });
    res.status(500).json({ error: { code: "internal_error", message: "Internal server error" } });
  });

  return app;
}
