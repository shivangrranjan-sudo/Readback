/**
 * Concurrency tests that need a real multi-connection PostgreSQL server
 * (PGlite is single-connection). Skipped unless TEST_DATABASE_URL is set; CI
 * runs them against a postgres:17 service container.
 *
 *   TEST_DATABASE_URL=postgres://user:pw@localhost:5432/db npm test
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createPgDatabase, type Database } from "../src/db/database.ts";
import { migrate } from "../src/db/migrate.ts";
import { applyCheckToIncidents } from "../src/incidents/incidentService.ts";
import { getMonitor } from "../src/monitors/monitorService.ts";
import { claimDueMonitors } from "../src/worker/scheduler.ts";
import { silentLogger } from "../src/lib/logger.ts";
import { generateKey, parseKeyRing } from "../src/security/secrets.ts";
import { createSsrfPolicy } from "../src/security/ssrf.ts";

const url = process.env.TEST_DATABASE_URL;

describe("PostgreSQL concurrency", { skip: !url && "TEST_DATABASE_URL not set" }, () => {
  let db: Database;
  before(async () => {
    db = createPgDatabase(url!, 20);
    await migrate(db);
    await db.exec("TRUNCATE monitors, openapi_specs, notification_channels RESTART IDENTITY CASCADE");
  });
  after(() => db?.close());

  async function newMonitor(name: string) {
    const r = await db.query<{ id: number }>(
      "INSERT INTO monitors (name, url, failure_threshold) VALUES ($1, 'https://example.com', 1) RETURNING id",
      [name],
    );
    return r.rows[0]!.id;
  }

  async function insertCheck(monitorId: number) {
    const r = await db.query<{ id: number }>(
      "INSERT INTO checks (monitor_id, trigger, status, failure_kind, started_at, finished_at) VALUES ($1, 'manual', 'failed', 'http_error', now(), now()) RETURNING id",
      [monitorId],
    );
    return r.rows[0]!.id;
  }

  it("opens exactly one incident under 25 concurrent failing checks", async () => {
    const monitorId = await newMonitor("race");
    await db.query("INSERT INTO notification_channels (name, url, secret_encrypted) VALUES ('c', 'https://example.com/hook', 'x')");
    const checkIds = await Promise.all(Array.from({ length: 25 }, () => insertCheck(monitorId)));

    const results = await Promise.all(
      checkIds.map((checkId) =>
        db.transaction(async (tx) => {
          const m = await getMonitor(tx, monitorId, { forUpdate: true });
          return applyCheckToIncidents(tx, m, {
            id: checkId, status: "failed", failureKind: "http_error", errorMessage: "HTTP 500", httpStatus: 500, latencyMs: 5,
          });
        }),
      ),
    );

    assert.equal(results.filter((r) => r.action.type === "open").length, 1);
    const incidents = await db.query<{ failure_count: number }>("SELECT failure_count FROM incidents WHERE monitor_id = $1", [monitorId]);
    assert.equal(incidents.rows.length, 1);
    assert.equal(incidents.rows[0]!.failure_count, 25);
    const notes = await db.query("SELECT 1 FROM notifications n JOIN incidents i ON i.id = n.incident_id WHERE i.monitor_id = $1", [monitorId]);
    assert.equal(notes.rowCount, 1, "exactly one 'opened' notification");
    const m = await getMonitor(db, monitorId);
    assert.equal(m.consecutiveFailures, 25);
  });

  it("the partial unique index rejects a second open incident even without locking", async () => {
    const monitorId = await newMonitor("constraint");
    await db.query("INSERT INTO incidents (monitor_id, status, category, title) VALUES ($1, 'open', 'x', 'x')", [monitorId]);
    await assert.rejects(
      db.query("INSERT INTO incidents (monitor_id, status, category, title) VALUES ($1, 'open', 'y', 'y')", [monitorId]),
      (e: { code?: string }) => e.code === "23505",
    );
  });

  it("concurrent schedulers never claim the same monitor twice", async () => {
    await db.exec("UPDATE monitors SET enabled = false");
    const ids = await Promise.all(Array.from({ length: 30 }, (_, i) => newMonitor(`sched-${i}`)));
    const ctx = { db, keyRing: parseKeyRing(`k:${generateKey()}`), policy: createSsrfPolicy(), logger: silentLogger, maxResponseBytes: 1 };
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimDueMonitors(ctx, 10)));
    const all = claims.flat();
    assert.equal(new Set(all).size, all.length, "no monitor claimed twice");
    assert.deepEqual([...all].sort((a, b) => a - b), [...ids].sort((a, b) => a - b));
  });
});
