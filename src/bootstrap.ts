import path from "node:path";
import { loadConfig, type AppConfig } from "./config.ts";
import type { AppContext } from "./context.ts";
import { createDatabase } from "./db/database.ts";
import { migrate } from "./db/migrate.ts";
import { createLogger } from "./lib/logger.ts";
import { createSsrfPolicy } from "./security/ssrf.ts";
import { createAnthropicAnalyzer } from "./ai/anthropicAnalyzer.ts";

export const PROJECT_ROOT = path.resolve(import.meta.dirname, import.meta.dirname.includes(`${path.sep}dist${path.sep}`) ? "../.." : "..");

/** Build the shared application context from the environment and run migrations. */
export async function bootstrap(component: string): Promise<{ config: AppConfig; ctx: AppContext }> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, { component });
  const db = await createDatabase(config.databaseUrl);
  const applied = await migrate(db, (m) => logger.info(m));
  if (applied.length === 0) logger.debug("database schema up to date");
  if (config.ssrfAllowedHosts.length > 0) {
    logger.warn("SSRF allow-list active: these hosts bypass private-address protection", { hosts: config.ssrfAllowedHosts });
  }
  return {
    config,
    ctx: {
      db,
      keyRing: config.keyRing,
      policy: createSsrfPolicy(config.ssrfAllowedHosts),
      logger,
      maxResponseBytes: config.maxResponseBytes,
      analyzer: config.aiAnalysisEnabled ? createAnthropicAnalyzer({ model: config.aiModel }) : undefined,
    },
  };
}

export function onShutdown(fn: () => Promise<void>): void {
  let shuttingDown = false;
  const handler = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`received ${signal}, shutting down`);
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
