/**
 * Observation coverage: the worker heartbeat, recorded gaps, the "not running
 * right now" state, and how gaps show up in coverage, the dashboard, the
 * fleet timeline, the activity feed and incidents.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { blindSeconds, monitorCoverage, recordHeartbeat, type ObservationGap } from "../src/monitoring/coverage.ts";
import { startWorker } from "../src/worker/scheduler.ts";
import { startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
const HOUR = 3_600_000;

const gap = (fromH: number, toH: number | null, base: number): ObservationGap => ({
  id: 1,
  startedAt: new Date(base + fromH * HOUR),
  endedAt: toH === null ? null : new Date(base + toH * HOUR),
  source: "heartbeat",
  durationSeconds: 0,
});

describe("coverage arithmetic", () => {
  const base = Date.UTC(2026, 10, 14, 0, 0, 0);
  const from = new Date(base);
  const to = new Date(base + 24 * HOUR);

  it("counts only the part of a gap inside the window", () => {
    assert.equal(blindSeconds([gap(-2, 3, base)], from, to), 3 * 3600);
    assert.equal(blindSeconds([gap(20, 30, base)], from, to), 4 * 3600);
    assert.equal(blindSeconds([gap(22, null, base)], from, to), 2 * 3600, "an ongoing gap runs until now");
    assert.equal(blindSeconds([gap(-5, -1, base)], from, to), 0);
  });

  it("measures a monitor from when it was created, and estimates missed checks", () => {
    const m = { createdAt: new Date(base + 12 * HOUR), intervalSeconds: 900, enabled: true };
    const c = monitorCoverage([gap(2, 4, base), gap(15, 18, base)], m, from, to);
    assert.equal(c.blindSeconds, 3 * 3600, "the gap before it existed doesn't count");
    assert.equal(c.coveragePct, 75);
    assert.equal(c.missedChecks, 12, "3 hours at one check per 15 minutes");
    assert.equal(monitorCoverage([gap(15, 18, base)], { ...m, enabled: false }, from, to).missedChecks, 0, "paused monitors miss nothing");
    assert.equal(monitorCoverage([], m, from, to).coveragePct, 100);
  });
});

describe("observation gaps", () => {
  let s: Stack;
  let monitorId: number;
  before(async () => {
    s = await startStack();
    const m = await s.call("POST", "/api/monitors", { name: "watched", url: `${s.demoUrl}/users/42`, intervalSeconds: 600 });
    monitorId = m.body.monitor.id;
    // Pretend the monitor has existed for a day, so a gap within that day counts.
    await s.ctx.db.query("UPDATE monitors SET created_at = now() - interval '24 hours' WHERE id = $1", [monitorId]);
  });
  after(() => s.stop());
  beforeEach(async () => {
    await s.ctx.db.query("DELETE FROM observation_gaps");
    await s.ctx.db.query("DELETE FROM observer_heartbeat");
  });

  const setLastSeen = (sql: string) => s.ctx.db.query(`UPDATE observer_heartbeat SET last_seen_at = ${sql}`);

  it("records nothing on the first heartbeat or while beats are regular", async () => {
    assert.equal(await recordHeartbeat(s.ctx.db), null);
    assert.equal(await recordHeartbeat(s.ctx.db), null);
    const cov = await s.call("GET", "/api/coverage");
    assert.equal(cov.status, 200);
    assert.equal(cov.body.observer.running, true);
    assert.equal(cov.body.gaps.length, 0);
    assert.equal(cov.body.coveragePct, 100);
  });

  it("records a gap when the worker comes back after a long silence", async () => {
    await recordHeartbeat(s.ctx.db);
    await setLastSeen("now() - interval '3 hours'");
    const worker = startWorker(s.ctx, { concurrency: 2, pollMs: 50, autoStart: false });
    await worker.tick();
    await worker.stop();

    const gaps = await s.ctx.db.query<{ secs: number; source: string }>(
      "SELECT extract(epoch FROM ended_at - started_at)::int AS secs, source FROM observation_gaps",
    );
    assert.equal(gaps.rows.length, 1);
    assert.ok(Math.abs(gaps.rows[0]!.secs - 3 * 3600) < 60, `${gaps.rows[0]!.secs}s`);
    assert.equal(gaps.rows[0]!.source, "heartbeat");

    const cov = await s.call("GET", "/api/coverage?hours=24");
    assert.equal(cov.body.gaps.length, 1);
    assert.ok(cov.body.coveragePct > 87 && cov.body.coveragePct < 88, `coverage ${cov.body.coveragePct}`);
    const mine = cov.body.monitors.find((m: { monitorId: number }) => m.monitorId === monitorId);
    assert.equal(mine.missedChecks, 18, "3 hours at one check per 10 minutes");
    const since = new Date(cov.body.observer.watchingSince).getTime();
    assert.ok(Date.now() - since < 60_000, "watching again since just now");

    // Everywhere the gap should be visible.
    const dash = await s.call("GET", "/api/dashboard");
    const card = dash.body.monitors.find((m: { id: number }) => m.id === monitorId);
    assert.ok(card.coverage24h < 88);
    assert.equal(card.missedChecks24h, 18);
    const timeline = await s.call("GET", "/api/timeline?minutes=1440");
    assert.equal(timeline.body.gaps.length, 1);
    const activity = await s.call("GET", "/api/activity");
    const item = activity.body.items.find((i: { type: string }) => i.type === "observer.gap");
    assert.ok(item, "gap in the activity feed");
    assert.ok(Math.abs(Number(item.detail) - 3 * 3600) < 60);
  });

  it("only one of several workers records the same gap", async () => {
    await recordHeartbeat(s.ctx.db);
    await setLastSeen("now() - interval '1 hour'");
    const results = await Promise.all([recordHeartbeat(s.ctx.db), recordHeartbeat(s.ctx.db), recordHeartbeat(s.ctx.db)]);
    assert.equal(results.filter(Boolean).length, 1);
  });

  it("ignores a short restart", async () => {
    await recordHeartbeat(s.ctx.db);
    await setLastSeen("now() - interval '60 seconds'");
    assert.equal(await recordHeartbeat(s.ctx.db), null);
  });

  it("shows an ongoing gap while no worker is running", async () => {
    await recordHeartbeat(s.ctx.db);
    await setLastSeen("now() - interval '30 minutes'");
    const cov = await s.call("GET", "/api/coverage");
    assert.equal(cov.body.observer.running, false);
    assert.equal(cov.body.gaps.length, 1);
    assert.equal(cov.body.gaps[0].id, null);
    assert.equal(cov.body.gaps[0].endedAt, null);
    assert.ok(cov.body.gaps[0].durationSeconds >= 1790);
  });

  it("flags incidents that overlap a period nobody was watching", async () => {
    await recordHeartbeat(s.ctx.db);
    await setLastSeen("now() - interval '2 hours'");
    await recordHeartbeat(s.ctx.db); // the worker came back...
    s.demo.setScenario("http_500"); // ...and the first check fails
    try {
      const r = await s.call("POST", `/api/monitors/${monitorId}/check`);
      const incident = await s.call("GET", `/api/incidents/${r.body.incident.id}`);
      assert.equal(incident.body.blindSpots.length, 1);
      assert.ok(incident.body.blindSpots[0].durationSeconds >= 7100);
    } finally {
      s.demo.setScenario("normal");
    }
  });

  it("the upgrade finds long silences in the check history that predate the heartbeat", async () => {
    const sql = readFileSync(path.resolve(import.meta.dirname, "..", "migrations", "008_coverage_and_diagnosis.sql"), "utf8");
    const backfill = /INSERT INTO observation_gaps[\s\S]*?;/.exec(sql)![0];
    await s.ctx.db.query("DELETE FROM checks");
    const at = (hoursAgo: number) =>
      s.ctx.db.query(
        `INSERT INTO checks (monitor_id, trigger, status, started_at, finished_at)
         VALUES ($1, 'scheduled', 'passed', now() - make_interval(secs => $2), now() - make_interval(secs => $2))`,
        [monitorId, hoursAgo * 3600],
      );
    // Every 10 minutes, then a 9-hour night, then every 10 minutes again.
    for (const h of [12, 11.83, 11.67, 2.67, 2.5, 2.33]) await at(h);
    await s.ctx.db.exec(backfill);
    const gaps = await s.ctx.db.query<{ hours: number; source: string }>(
      "SELECT round(extract(epoch FROM ended_at - started_at) / 3600)::int AS hours, source FROM observation_gaps",
    );
    assert.deepEqual(gaps.rows, [{ hours: 9, source: "check_history" }], "the night, and not the normal 10-minute spacing");
  });

  it("validates the window", async () => {
    assert.equal((await s.call("GET", "/api/coverage?hours=0")).status, 400);
    assert.equal((await s.call("GET", "/api/coverage?hours=abc")).status, 400);
  });
});
