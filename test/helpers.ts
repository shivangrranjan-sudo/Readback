import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createDemoApp } from "../demo-api/app.ts";
import type { AppContext } from "../src/context.ts";
import { randomBytes } from "node:crypto";
import { createPgDatabase, createPgliteDatabase, type Database } from "../src/db/database.ts";
import { migrate } from "../src/db/migrate.ts";
import { createApp } from "../src/http/app.ts";
import { silentLogger } from "../src/lib/logger.ts";
import { generateKey, parseKeyRing } from "../src/security/secrets.ts";
import { createSsrfPolicy } from "../src/security/ssrf.ts";

export const API_TOKEN = "test-token-0123456789abcdef";

const listen = (app: { listen: (port: number, host: string, cb: () => void) => Server }) =>
  new Promise<{ server: Server; url: string; port: number }>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}`, port });
    });
  });

/** A complete, isolated ContractPulse stack: in-memory Postgres, API server and demo API. */
export async function startStack() {
  const demo = createDemoApp({ slowMs: 600, timeoutMs: 5000 });
  const demoServer = await listen(demo.app);

  // Default: in-process PGlite. With TEST_DATABASE_URL, run against a real
  // PostgreSQL server, isolated in a throwaway schema per stack.
  let db: Database;
  let dropSchema: (() => Promise<void>) | null = null;
  const realUrl = process.env.TEST_DATABASE_URL;
  if (realUrl) {
    const schema = `test_${randomBytes(6).toString("hex")}`;
    const admin = createPgDatabase(realUrl, 1);
    await admin.exec(`CREATE SCHEMA ${schema}`);
    const url = new URL(realUrl);
    url.searchParams.set("options", `-c search_path=${schema}`);
    db = createPgDatabase(url.toString(), 5);
    dropSchema = async () => {
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
    };
  } else {
    db = await createPgliteDatabase();
  }
  await migrate(db);
  const ctx: AppContext = {
    db,
    keyRing: parseKeyRing(`test:${generateKey()}`),
    // The demo API runs on loopback, so it must be explicitly allow-listed —
    // exactly like the Docker Compose demo setup.
    policy: createSsrfPolicy([`127.0.0.1:${demoServer.port}`]),
    logger: silentLogger,
    maxResponseBytes: 1024 * 1024,
  };
  const api = await listen(createApp(ctx, { apiToken: API_TOKEN }));

  async function call<T = any>(method: string, path: string, body?: unknown, token = API_TOKEN) {
    const res = await fetch(api.url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }

  return {
    ctx,
    demo,
    demoUrl: demoServer.url,
    apiUrl: api.url,
    call,
    async stop() {
      demo.clearTimers();
      for (const s of [api.server, demoServer.server]) {
        s.closeAllConnections();
        await new Promise((r) => s.close(r));
      }
      await db.close();
      await dropSchema?.();
    },
  };
}
