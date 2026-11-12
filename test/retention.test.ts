import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { monitorHistory, runRetention } from "../src/maintenance/retention.ts";
import { startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;

describe("check retention and rollups", () => {
  let s: Stack;
  let monitorId: number;

  /** Insert a check `hoursAgo` hours in the past (minute offset keeps them inside one hour bucket). */
  async function insertCheck(hoursAgo: number, status: string, latency: number | null, minute = 10) {
    const r = await s.ctx.db.query<{ id: number }>(
      `INSERT INTO checks (monitor_id, trigger, status, latency_ms, started_at, finished_at)
       VALUES ($1, 'scheduled', $2, $3,
               date_trunc('hour', now()) - make_interval(hours => $4) + make_interval(mins => $5),
               date_trunc('hour', now()) - make_interval(hours => $4) + make_interval(mins => $5))
       RETURNING id`,
      [monitorId, status, latency, hoursAgo, minute],
    );
    return r.rows[0]!.id;
  }

  before(async () => {
    s = await startStack();
    const m = await s.call("POST", "/api/monitors", { name: "r", url: `${s.demoUrl}/users/42`, enabled: false });
    monitorId = m.body.monitor.id;
    // 40 days ago: 4 checks, one failed (will be deleted after rollup)
    await insertCheck(40 * 24, "passed", 100);
    await insertCheck(40 * 24, "passed", 200, 20);
    await insertCheck(40 * 24, "degraded", 900, 30);
    await insertCheck(40 * 24, "failed", null, 40);
    // 2 hours ago: recent, kept
    await insertCheck(2, "passed", 50);
    await insertCheck(2, "failed", 70, 30);
  });
  after(() => s.stop());

  it("rolls up completed hours and deletes only old, rolled-up checks", async () => {
    const r = await runRetention(s.ctx, { retentionDays: 30 });
    assert.equal(r.ran, true);
    assert.equal(r.checksDeleted, 4);

    const rollups = await s.ctx.db.query<{ total: number; passed: number; degraded: number; failed: number; latency_count: number; latency_sum: number; latency_max: number; latency_p50: number }>(
      "SELECT * FROM check_rollups WHERE monitor_id = $1 ORDER BY bucket_start",
      [monitorId],
    );
    assert.equal(rollups.rows.length, 2);
    const old = rollups.rows[0]!;
    assert.deepEqual([old.total, old.passed, old.degraded, old.failed], [4, 2, 1, 1]);
    assert.equal(old.latency_count, 3);
    assert.equal(Number(old.latency_sum), 1200);
    assert.equal(old.latency_max, 900);
    assert.equal(old.latency_p50, 200);

    const remaining = await s.ctx.db.query("SELECT 1 FROM checks WHERE monitor_id = $1", [monitorId]);
    assert.equal(remaining.rowCount, 2, "recent checks are kept");
  });

  it("is idempotent", async () => {
    const r = await runRetention(s.ctx, { retentionDays: 30 });
    assert.equal(r.checksDeleted, 0);
    const rollups = await s.ctx.db.query<{ total: number }>("SELECT total FROM check_rollups WHERE monitor_id = $1 ORDER BY bucket_start", [monitorId]);
    assert.deepEqual(rollups.rows.map((x) => x.total), [4, 2]);
  });

  it("keeps checks that are incident evidence", async () => {
    const evidence = await insertCheck(50 * 24, "failed", null);
    await s.ctx.db.query(
      "INSERT INTO incidents (monitor_id, status, category, title, first_check_id, resolved_at) VALUES ($1, 'resolved', 'http_error', 't', $2, now())",
      [monitorId, evidence],
    );
    await insertCheck(50 * 24, "failed", null, 30); // not referenced → deleted once rolled up
    // These rows landed in an hour older than the rollup watermark ("late data"):
    // retention must not delete them until that hour has a rollup.
    assert.equal((await runRetention(s.ctx, { retentionDays: 30 })).checksDeleted, 0, "unrolled hour is never deleted");
    const { rollupHours } = await import("../src/maintenance/retention.ts");
    await rollupHours(s.ctx.db, new Date(Date.now() - 51 * 24 * 3600_000));
    const r = await runRetention(s.ctx, { retentionDays: 30 });
    assert.equal(r.checksDeleted, 1);
    assert.equal((await s.ctx.db.query("SELECT 1 FROM checks WHERE id = $1", [evidence])).rowCount, 1);
  });

  it("serves long-term history with uptime", async () => {
    const h = await monitorHistory(s.ctx.db, monitorId, { days: 60, resolution: "day" });
    assert.equal(h.totalChecks, 4 + 2 + 2);
    // up = passed + degraded: 3/4 (day -40) + 1/2 (2h ago) + 0/2 (day -50)
    assert.equal(h.uptimePercent, 50);
    const api = await s.call("GET", `/api/monitors/${monitorId}/history?days=60&resolution=hour`);
    assert.equal(api.status, 200);
    assert.equal(api.body.points.length, 3);
    assert.equal((await s.call("GET", `/api/monitors/${monitorId}/history?days=0`)).status, 400);
  });
});
