import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startStack } from "./helpers.ts";

describe("setup step (login → token → monitored request)", () => {
  let s: Awaited<ReturnType<typeof startStack>>;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  const login = (password = "demo-password") => ({
    url: `${s.demoUrl}/auth/login`,
    method: "POST",
    body: { username: "demo", password },
    extract: [{ from: "body", path: "access_token", toHeader: "Authorization", prefix: "Bearer " }],
  });

  it("logs in, injects the token and passes", async () => {
    const m = await s.call("POST", "/api/monitors", {
      name: "secure", url: `${s.demoUrl}/secure/users/42`, maxRetries: 0, setupStep: login(),
      assertions: [{ path: "id", operator: "equals", expected: 42 }],
    });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    // Secrets are never returned.
    assert.ok(!JSON.stringify(m.body).includes("demo-password"));
    assert.equal(m.body.monitor.setupStep.secretsConfigured, true);
    assert.equal(m.body.monitor.setupStep.body, undefined);

    const r = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    assert.equal(r.body.check.status, "passed", JSON.stringify(r.body.check));

    // Neither the password nor any issued token is persisted.
    const row = await s.ctx.db.query<Record<string, unknown>>("SELECT * FROM monitors WHERE id = $1", [m.body.monitor.id]);
    assert.ok(!JSON.stringify(row.rows[0]).includes("demo-password"));
    const checks = await s.ctx.db.query("SELECT * FROM checks WHERE monitor_id = $1", [m.body.monitor.id]);
    assert.ok(!/[0-9a-f]{32}/.test(JSON.stringify(checks.rows)), "no token in stored checks");
  });

  it("fails as setup_failed (without leaking values) when login is rejected", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "bad login", url: `${s.demoUrl}/secure/users/42`, maxRetries: 0, setupStep: login("wrong") });
    const r = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    assert.equal(r.body.check.failureKind, "setup_failed");
    assert.equal(r.body.check.errorMessage, "Setup step returned HTTP 401");
    assert.equal(r.body.incident.action, "open");
    const inc = await s.call("GET", `/api/incidents/${r.body.incident.id}`);
    assert.equal(inc.body.incident.title, "Setup (login) step is failing");
  });

  it("reports a missing extraction path", async () => {
    const step = { ...login(), extract: [{ from: "body", path: "token", toHeader: "Authorization", prefix: "Bearer " }] };
    const m = await s.call("POST", "/api/monitors", { name: "bad path", url: `${s.demoUrl}/secure/users/42`, maxRetries: 0, setupStep: step });
    const r = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    assert.equal(r.body.check.errorMessage, "Setup step response has no usable value at $.token");
  });

  it("extracts from response headers too", async () => {
    const step = {
      ...login(),
      extract: [
        { from: "body", path: "access_token", toHeader: "Authorization", prefix: "Bearer " },
        { from: "header", name: "X-Session-Id", toHeader: "X-Session-Id" },
      ],
    };
    const m = await s.call("POST", "/api/monitors", { name: "hdr", url: `${s.demoUrl}/secure/users/42`, maxRetries: 0, setupStep: step });
    const r = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    assert.equal(r.body.check.status, "passed");
  });

  it("validates setup steps: SSRF, reserved headers, credential headers", async () => {
    const base = { name: "v", url: `${s.demoUrl}/secure/users/42` };
    const internal = await s.call("POST", "/api/monitors", { ...base, setupStep: { ...login(), url: "http://169.254.169.254/latest" } });
    assert.equal(internal.status, 400);
    const reserved = await s.call("POST", "/api/monitors", { ...base, setupStep: { ...login(), extract: [{ from: "body", path: "a", toHeader: "Host" }] } });
    assert.equal(reserved.status, 400);
    const leaky = await s.call("POST", "/api/monitors", { ...base, setupStep: { ...login(), headers: { "X-Api-Key": "k" } } });
    assert.equal(leaky.status, 400, "credentials must go in the encrypted body/auth, not plain headers");
  });

  it("can be removed with PATCH", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "rm", url: `${s.demoUrl}/users/42`, setupStep: login() });
    const p = await s.call("PATCH", `/api/monitors/${m.body.monitor.id}`, { setupStep: null });
    assert.equal(p.body.monitor.setupStep, null);
  });
});
