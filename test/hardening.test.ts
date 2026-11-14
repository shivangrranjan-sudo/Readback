/**
 * Regression tests for robustness fixes: header-only edits, rescheduling,
 * leases, sign-in lockout, security headers, AI evidence selection, and the
 * "test before save" endpoint.
 */
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { buildIncidentEvidence } from "../src/ai/evidence.ts";
import { createApp } from "../src/http/app.ts";
import { createRateLimiter } from "../src/http/rateLimit.ts";
import { leaseSecondsSql } from "../src/monitoring/checkService.ts";
import { startWorker } from "../src/worker/scheduler.ts";
import { API_TOKEN, startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;

describe("monitor edits", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("keeps the JSON content-type when only headers are edited", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "post", url: `${s.demoUrl}/users/42`, method: "POST", body: { a: 1 } });
    assert.equal(m.body.monitor.headers["content-type"], "application/json");
    const p = await s.call("PATCH", `/api/monitors/${m.body.monitor.id}`, { headers: { "X-Trace": "1" } });
    assert.equal(p.status, 200);
    assert.deepEqual(p.body.monitor.headers, { "x-trace": "1", "content-type": "application/json" });
    // An explicit content-type from the user still wins.
    const q = await s.call("PATCH", `/api/monitors/${m.body.monitor.id}`, { headers: { "Content-Type": "application/vnd.api+json" } });
    assert.equal(q.body.monitor.headers["content-type"], "application/vnd.api+json");
  });

  it("does not invent a content-type for text bodies or bodiless monitors", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "text", url: `${s.demoUrl}/users/42`, method: "POST", body: "plain text" });
    const p = await s.call("PATCH", `/api/monitors/${m.body.monitor.id}`, { headers: { "X-Trace": "1" } });
    assert.deepEqual(p.body.monitor.headers, { "x-trace": "1" });
  });

  it("applies a shorter interval immediately instead of after the old one", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "hourly", url: `${s.demoUrl}/users/42`, intervalSeconds: 3600 });
    const id = m.body.monitor.id;
    await s.call("POST", `/api/monitors/${id}/check`); // pushes next_run_at one hour ahead
    const before = await s.call("GET", `/api/monitors/${id}`);
    assert.ok(new Date(before.body.monitor.nextRunAt).getTime() - Date.now() > 3000_000);

    const p = await s.call("PATCH", `/api/monitors/${id}`, { intervalSeconds: 30 });
    const wait = new Date(p.body.monitor.nextRunAt).getTime() - Date.now();
    assert.ok(wait <= 31_000, `next run in ${wait} ms`);

    // A longer interval never pulls the next run later than already planned.
    const longer = await s.call("PATCH", `/api/monitors/${id}`, { intervalSeconds: 7200 });
    assert.ok(new Date(longer.body.monitor.nextRunAt).getTime() - Date.now() <= 31_000);

    // Re-enabling together with an interval change is still due right away.
    await s.call("PATCH", `/api/monitors/${id}`, { enabled: false });
    const re = await s.call("PATCH", `/api/monitors/${id}`, { enabled: true, intervalSeconds: 600 });
    assert.equal(re.status, 200, JSON.stringify(re.body));
    assert.ok(new Date(re.body.monitor.nextRunAt).getTime() - Date.now() <= 1000);
  });

  it("leases cover every attempt, the setup step and the backoff sleeps", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "lease", url: `${s.demoUrl}/users/42`, timeoutMs: 10_000, maxRetries: 2 });
    const r = await s.ctx.db.query<{ secs: number }>(`SELECT (${leaseSecondsSql("m.")})::float AS secs FROM monitors m WHERE m.id = $1`, [m.body.monitor.id]);
    // 3 attempts + 1 setup request at 10s each, 2 backoffs of up to 4s, 60s slack.
    assert.equal(r.rows[0]!.secs, 10 * 4 + 2 * 4 + 60);
  });
});

describe("sign-in lockout and security headers", () => {
  let s: Stack;
  let server: Server;
  let url: string;
  before(async () => {
    s = await startStack();
    const app = createApp(s.ctx, { apiToken: API_TOKEN, authFailureLimit: 3, authFailureWindowMs: 60_000 });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await s.stop();
  });

  const get = (token?: string) => fetch(`${url}/api/monitors`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it("locks an address out after repeated wrong tokens, but not for missing credentials", async () => {
    for (let i = 0; i < 5; i++) assert.equal((await get()).status, 401, "no credentials is not a guess");
    assert.equal((await get(API_TOKEN)).status, 200);

    for (let i = 0; i < 3; i++) assert.equal((await get(`wrong-token-number-${i}`)).status, 401);
    const blocked = await get(API_TOKEN);
    assert.equal(blocked.status, 429, "even the right token is refused during a lockout");
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    assert.equal(((await blocked.json()) as { error: { code: string } }).error.code, "too_many_attempts");
    // Public endpoints are unaffected.
    assert.equal((await fetch(`${url}/health`)).status, 200);
  });

  it("sends a restrictive Content-Security-Policy", async () => {
    const res = await fetch(`${url}/health`);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), "inline scripts must stay forbidden");
  });
});

describe("rate limiter", () => {
  it("counts within a window and forgets afterwards", () => {
    let t = 0;
    const rl = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
    assert.equal(rl.blockedFor("a"), 0);
    assert.equal(rl.hit("a"), false);
    assert.equal(rl.hit("a"), true);
    assert.equal(rl.blockedFor("a"), 1);
    assert.equal(rl.blockedFor("b"), 0, "keys are independent");
    t = 1001;
    assert.equal(rl.blockedFor("a"), 0);
    assert.equal(rl.size(), 0);
  });

  it("keeps memory bounded under a flood of distinct keys", () => {
    const rl = createRateLimiter({ limit: 2, windowMs: 60_000, maxKeys: 100 });
    for (let i = 0; i < 1000; i++) rl.hit(`k${i}`);
    assert.ok(rl.size() <= 100, `size ${rl.size()}`);
  });
});

describe("AI evidence for long incidents", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("includes how the incident started AND its most recent checks", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "long", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    const id = m.body.monitor.id;
    await s.call("POST", `/api/monitors/${id}/check`);
    s.demo.setScenario("http_500");
    const first = await s.call("POST", `/api/monitors/${id}/check`);
    let last = first;
    for (let i = 0; i < 29; i++) last = await s.call("POST", `/api/monitors/${id}/check`);
    s.demo.setScenario("normal");

    const e = await buildIncidentEvidence(s.ctx.db, first.body.incident.id);
    const ids = e.checks.map((c) => c.checkId);
    assert.equal(ids.length, 20);
    assert.equal(ids[0], first.body.check.id, "opening check present");
    assert.equal(ids.at(-1), last.body.check.id, "latest check present");
    assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b), "ordered, no duplicates");
  });

  it("returns every check when the incident is short", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "short", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    s.demo.setScenario("http_500");
    const first = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    for (let i = 0; i < 6; i++) await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    s.demo.setScenario("normal");
    const e = await buildIncidentEvidence(s.ctx.db, first.body.incident.id);
    assert.equal(e.checks.length, 7);
  });
});

describe("test before save", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  const counts = async () => {
    const r = await s.ctx.db.query<{ monitors: number; checks: number; incidents: number }>(
      `SELECT (SELECT count(*) FROM monitors)::int AS monitors, (SELECT count(*) FROM checks)::int AS checks,
              (SELECT count(*) FROM incidents)::int AS incidents`,
    );
    return r.rows[0]!;
  };

  it("runs a configuration once and stores nothing", async () => {
    const start = await counts();
    const ok = await s.call("POST", "/api/monitors/test", {
      url: `${s.demoUrl}/users/42`,
      assertions: [{ path: "id", operator: "equals", expected: 42 }],
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.result.status, "passed");
    assert.equal(ok.body.result.httpStatus, 200);
    assert.ok(ok.body.result.observedSchema.properties.email, "shows the response structure");

    const bad = await s.call("POST", "/api/monitors/test", {
      url: `${s.demoUrl}/users/42`,
      assertions: [{ path: "id", operator: "equals", expected: 7 }],
    });
    assert.equal(bad.body.result.status, "failed");
    assert.equal(bad.body.result.failureKind, "assertion_failed");
    assert.deepEqual(await counts(), start);
  });

  it("validates input like saving does", async () => {
    assert.equal((await s.call("POST", "/api/monitors/test", {})).status, 400);
    assert.equal((await s.call("POST", "/api/monitors/test", { url: "http://127.0.0.1:5432/" })).status, 400);
    assert.equal((await s.call("POST", "/api/monitors/test", { url: `${s.demoUrl}/users/42`, nope: 1 })).status, 400);
    assert.equal((await s.call("POST", "/api/monitors/test", { monitorId: 999_999 })).status, 404);
  });

  it("falls back to a saved monitor's stored secrets when editing", async () => {
    const m = await s.call("POST", "/api/monitors", {
      name: "secure", url: `${s.demoUrl}/secure/users/42`, maxRetries: 0,
      setupStep: {
        url: `${s.demoUrl}/auth/login`, method: "POST", body: { username: "demo", password: "demo-password" },
        extract: [{ from: "body", path: "access_token", toHeader: "Authorization", prefix: "Bearer " }],
      },
    });
    const id = m.body.monitor.id;
    const before = await counts();

    // Only the changed field is sent; the login step comes from the saved monitor.
    const kept = await s.call("POST", "/api/monitors/test", { monitorId: id, assertions: [{ path: "email", operator: "exists" }] });
    assert.equal(kept.body.result.status, "passed", JSON.stringify(kept.body.result));
    assert.ok(!JSON.stringify(kept.body).includes("demo-password"));

    // Explicitly removing the login step makes the protected endpoint refuse us.
    const removed = await s.call("POST", "/api/monitors/test", { monitorId: id, setupStep: null });
    assert.equal(removed.body.result.failureKind, "http_error");
    assert.equal(removed.body.result.httpStatus, 401);

    // The saved monitor is untouched and nothing was recorded.
    assert.deepEqual(await counts(), before);
    assert.equal((await s.call("GET", `/api/monitors/${id}`)).body.monitor.setupStep.secretsConfigured, true);
  });
});

describe("worker jobs are independent", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("still delivers webhooks for incidents opened by scheduled checks", async () => {
    await s.call("POST", "/api/notification-channels", { name: "hook", url: `${s.demoUrl}/webhooks` });
    await s.call("POST", "/api/monitors", { name: "sched", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    s.demo.setScenario("http_500");
    const worker = startWorker(s.ctx, { concurrency: 2, pollMs: 50, autoStart: false });
    await worker.tick();
    await worker.stop();
    s.demo.setScenario("normal");
    const hooks = (await (await fetch(`${s.demoUrl}/webhooks`)).json()) as { count: number; webhooks: { body: { event: string } }[] };
    assert.equal(hooks.count, 1);
    assert.equal(hooks.webhooks[0]?.body.event, "incident.opened");
  });
});
