/**
 * The system the browser tests click through: the demo API plus a complete
 * Readback (in-memory database, built dashboard from web/dist), seeded with
 * a known state. Started by Playwright (playwright.config.ts) and stopped
 * when the tests finish.
 *
 *   monitors:  "Users API" (healthy), "Orders API" (failing, open incident),
 *              "Legacy profile API" (announces a deprecation)
 *   history:   a 3-hour gap when Readback wasn't running
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createDemoApp } from "../demo-api/app.ts";
import type { AppContext } from "../src/context.ts";
import { createPgliteDatabase } from "../src/db/database.ts";
import { migrate } from "../src/db/migrate.ts";
import { createApp } from "../src/http/app.ts";
import { silentLogger } from "../src/lib/logger.ts";
import { executeMonitorCheck } from "../src/monitoring/checkService.ts";
import { recordHeartbeat } from "../src/monitoring/coverage.ts";
import { createMonitor } from "../src/monitors/monitorService.ts";
import { generateKey, parseKeyRing } from "../src/security/secrets.ts";
import { createSsrfPolicy } from "../src/security/ssrf.ts";

export const E2E_PORT = Number(process.env.E2E_PORT ?? 3997);
export const E2E_TOKEN = "e2e-test-token-0123456789abcdef";

const webDist = path.resolve(import.meta.dirname, "..", "web", "dist");
if (!existsSync(path.join(webDist, "index.html"))) {
  console.error("web/dist is missing: build the dashboard first (cd web && npm run build).");
  process.exit(1);
}

// Each demo endpoint gets its own demo server, so one can fail while another passes.
async function demo(scenario: Parameters<ReturnType<typeof createDemoApp>["setScenario"]>[0]) {
  const d = createDemoApp({ slowMs: 50, timeoutMs: 2000 });
  d.setScenario(scenario);
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = d.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const healthy = await demo("normal");
const failing = await demo("http_500");
const deprecated = await demo("deprecated");

const db = await createPgliteDatabase();
await migrate(db);
const ctx: AppContext = {
  db,
  keyRing: parseKeyRing(`e2e:${generateKey()}`),
  policy: createSsrfPolicy([healthy, failing, deprecated]),
  logger: silentLogger,
  maxResponseBytes: 1024 * 1024,
};

const seed = async (name: string, host: string) => {
  const m = await createMonitor(ctx, { name, url: `http://${host}/users/42`, maxRetries: 0 });
  for (let i = 0; i < 3; i++) await executeMonitorCheck(ctx, m.id, "manual");
  return m.id;
};
await seed("Users API", healthy);
await seed("Orders API", failing);
await seed("Legacy profile API", deprecated);

// A gap that ended an hour ago: Readback "wasn't running" from 4 h to 1 h ago.
await recordHeartbeat(db);
await db.query("INSERT INTO observation_gaps (started_at, ended_at) VALUES (now() - interval '4 hours', now() - interval '1 hour')");

const app = createApp(ctx, { apiToken: E2E_TOKEN, staticDir: webDist });
app.listen(E2E_PORT, "127.0.0.1", () => console.log(`e2e server ready on http://127.0.0.1:${E2E_PORT}`));
