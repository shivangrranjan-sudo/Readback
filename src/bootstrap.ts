import path from "node:path";
import { loadConfig, type AppConfig } from "./config.ts";
import type { AppContext } from "./context.ts";
import { createDatabase } from "./db/database.ts";
import { migrate } from "./db/migrate.ts";
import { createLogger } from "./lib/logger.ts";
import { createSsrfPolicy } from "./security/ssrf.ts";
import { createAnthropicAnalyzer } from "./ai/anthropicAnalyzer.ts";
import { createConnectivityProbe } from "./monitoring/connectivity.ts";

export const PROJECT_ROOT = path.resolve(import.meta.dirname, import.meta.dirname.includes(`${path.sep}dist${path.sep}`) ? "../.." : "..");

/** Build the shared application context from the environment and run migrations. */
export async function bootstrap(component: string): Promise<{ config: AppConfig; ctx: AppContext }> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, { component });
  // Last-resort handlers. A stray rejected promise is logged and survived (one
  // bad code path must not stop all monitoring); a truly uncaught exception
  // leaves the process in an unknown state, so log it and let the supervisor
  // (Docker restart policy) start a clean one.
  process.on("unhandledRejection", (reason) => logger.error("unhandled promise rejection", { error: reason }));
  process.on("uncaughtException", (err) => {
    logger.error("uncaught exception, exiting", { error: err });
    process.exit(1);
  });
  const db = await createDatabase(config.databaseUrl, (err) => logger.warn("database connection lost (pool will reconnect)", { error: err }));
  const applied = await migrate(db, (m) => logger.info(m));
  if (applied.length === 0) logger.debug("database schema up to date");
  if (config.ssrfAllowedHosts.length > 0) {
    logger.warn("SSRF allow-list active: these hosts bypass private-address protection", { hosts: config.ssrfAllowedHosts });
  }
  const policy = createSsrfPolicy(config.ssrfAllowedHosts);
  return {
    config,
    ctx: {
      db,
      keyRing: config.keyRing,
      policy,
      logger,
      maxResponseBytes: config.maxResponseBytes,
      analyzer: config.aiAnalysisEnabled ? createAnthropicAnalyzer({ model: config.aiModel }) : undefined,
      connectivity: config.connectivityProbeUrls.length > 0 ? createConnectivityProbe({ urls: config.connectivityProbeUrls, policy }) : undefined,
      holdLocalFailures: config.holdAlertsWhenLocal,
    },
  };
}

/** Longer than the longest possible check (60s timeout x 6 attempts is the extreme; typical is seconds). */
const SHUTDOWN_DEADLINE_MS = 90_000;

export function onShutdown(fn: () => Promise<void>): void {
  let shuttingDown = false;
  const handler = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`received ${signal}, shutting down`);
    // Hard deadline: if something refuses to finish, exit anyway rather than
    // hang until the orchestrator sends SIGKILL.
    setTimeout(() => {
      console.error(`shutdown did not finish within ${SHUTDOWN_DEADLINE_MS} ms, forcing exit`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS).unref();
    fn()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(err);
        process.exit(1);
      });
  };
  process.on("SIGINT", () => handler("SIGINT"));
  process.on("SIGTERM", () => handler("SIGTERM"));
}
