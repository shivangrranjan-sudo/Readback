import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;

describe("maintenance windows", () => {
  let s: Stack;
  let monitorId: number;
  before(async () => {
    s = await startStack();
    await s.call("POST", "/api/notification-channels", { name: "hooks", url: `${s.demoUrl}/webhooks` });
    const m = await s.call("POST", "/api/monitors", { name: "m", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    monitorId = m.body.monitor.id;
  });
  after(() => s.stop());
  const check = () => s.call("POST", `/api/monitors/${monitorId}/check`);

  it("validates windows", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    assert.equal((await s.call("POST", "/api/maintenance-windows", { monitorId, endsAt: past })).status, 400);
    assert.equal((await s.call("POST", "/api/maintenance-windows", { monitorId: 9999, endsAt: new Date(Date.now() + 60_000).toISOString() })).status, 400);
    const tooLong = new Date(Date.now() + 40 * 24 * 3600_000).toISOString();
    assert.equal((await s.call("POST", "/api/maintenance-windows", { monitorId, endsAt: tooLong })).status, 400);
  });

  it("records failures during maintenance without opening incidents", async () => {
    const w = await s.call("POST", "/api/maintenance-windows", {
      monitorId,
      endsAt: new Date(Date.now() + 3600_000).toISOString(),
      reason: "database migration",
    });
    assert.equal(w.status, 201);
    s.demo.setScenario("http_500");
    const r1 = await check();
    const r2 = await check();
    assert.equal(r1.body.check.status, "failed");
    assert.equal(r1.body.check.inMaintenance, true);
    assert.equal(r1.body.maintenanceWindowId, w.body.window.id);
    assert.equal(r2.body.incident, null);
    assert.equal((await s.call("GET", `/api/incidents?monitorId=${monitorId}`)).body.incidents.length, 0);
    const m = await s.call("GET", `/api/monitors/${monitorId}`);
    assert.equal(m.body.monitor.consecutiveFailures, 0, "streak untouched");
    assert.equal(m.body.monitor.lastStatus, "failed", "last status still reflects reality");

    const active = await s.call("GET", "/api/maintenance-windows?state=active");
    assert.equal(active.body.windows.length, 1);

    // Ending the window restores normal incident handling.
    await s.call("POST", `/api/maintenance-windows/${w.body.window.id}/end`);
    assert.equal((await s.call("GET", "/api/maintenance-windows?state=active")).body.windows.length, 0);
    const r3 = await check();
    assert.equal(r3.body.check.inMaintenance, false);
    assert.equal(r3.body.incident.action, "open");
    s.demo.setScenario("normal");
    await check();
  });

  it("global windows (monitorId null) cover every monitor", async () => {
    const w = await s.call("POST", "/api/maintenance-windows", { endsAt: new Date(Date.now() + 600_000).toISOString() });
    assert.equal(w.body.window.monitorId, null);
    s.demo.setScenario("http_500");
    const r = await check();
    assert.equal(r.body.check.inMaintenance, true);
    assert.equal(r.body.incident, null);
    s.demo.setScenario("normal");
    assert.equal((await s.call("DELETE", `/api/maintenance-windows/${w.body.window.id}`)).status, 204);
  });

  it("maintenance checks are excluded from the latency baseline and uptime", async () => {
    const { latencySamples } = await import("../src/monitoring/checkService.ts");
    const { getMonitor } = await import("../src/monitors/monitorService.ts");
    const samples = await latencySamples(s.ctx.db, await getMonitor(s.ctx.db, monitorId));
    const maint = await s.ctx.db.query("SELECT 1 FROM checks WHERE monitor_id = $1 AND in_maintenance", [monitorId]);
    assert.ok(maint.rowCount >= 3);
    const passedOutside = await s.ctx.db.query("SELECT 1 FROM checks WHERE monitor_id = $1 AND status = 'passed' AND NOT in_maintenance", [monitorId]);
    assert.equal(samples.length, passedOutside.rowCount);
  });
});
