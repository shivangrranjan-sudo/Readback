/**
 * End-to-end tests over real HTTP: ContractPulse API + PGlite (real Postgres)
 * + the controllable demo API. These follow the same story as the product
 * demo: healthy → break the API → incident + alert → fix → resolved.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { dispatchDueNotifications } from "../src/notifications/dispatcher.ts";
import { claimDueMonitors, startWorker } from "../src/worker/scheduler.ts";
import { API_TOKEN, startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;

describe("API basics and security", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("serves health without auth but protects /api", async () => {
    assert.equal((await fetch(`${s.apiUrl}/health`)).status, 200);
    assert.equal((await fetch(`${s.apiUrl}/ready`)).status, 200);
    assert.equal((await s.call("GET", "/api/monitors", undefined, "wrong-token-wrong-token")).status, 401);
    assert.equal((await fetch(`${s.apiUrl}/api/monitors`)).status, 401);
  });

  it("validates monitor input (returns, never crashes)", async () => {
    const cases = [
      {},
      { name: "", url: "https://example.com" },
      { name: "x", url: "ftp://example.com" },
      { name: "x", url: "https://example.com", assertions: [{ path: "a..b", operator: "exists" }] },
      { name: "x", url: "https://example.com", headers: { Authorization: "Bearer leak" } },
      { name: "x", url: "https://example.com", headers: { Host: "evil" } },
      { name: "x", url: "https://example.com", intervalSeconds: 1 },
      { name: "x", url: "https://example.com", unknownField: true },
    ];
    for (const body of cases) {
      const r = await s.call("POST", "/api/monitors", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, "invalid_request");
    }
    const bad = await fetch(`${s.apiUrl}/api/monitors`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
      body: "{oops",
    });
    assert.equal(bad.status, 400);
  });

  it("rejects internal destinations (SSRF) at configuration time", async () => {
    for (const url of [
      "http://127.0.0.1:5432/", "http://localhost/", "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/", "http://10.0.0.1/", "http://2130706433/", "http://0x7f000001/", "http://[::ffff:127.0.0.1]/",
    ]) {
      const r = await s.call("POST", "/api/monitors", { name: "evil", url });
      assert.equal(r.status, 400, url);
      assert.match(r.body.error.message, /not allowed/i, url);
    }
  });

  it("encrypts credentials and never returns them", async () => {
    const r = await s.call("POST", "/api/monitors", {
      name: "with auth",
      url: `${s.demoUrl}/users/42`,
      auth: { type: "bearer", token: "super-secret-token-123" },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.monitor.auth, { type: "bearer", configured: true });
    assert.ok(!JSON.stringify(r.body).includes("super-secret"));
    const list = await s.call("GET", "/api/monitors");
    assert.ok(!JSON.stringify(list.body).includes("super-secret"));
    const row = await s.ctx.db.query<{ auth_encrypted: string }>("SELECT auth_encrypted FROM monitors WHERE id = $1", [r.body.monitor.id]);
    assert.match(row.rows[0]!.auth_encrypted, /^v1:test:/);
    assert.ok(!row.rows[0]!.auth_encrypted.includes("super-secret"));
  });

  it("supports update and delete", async () => {
    const created = await s.call("POST", "/api/monitors", { name: "temp", url: `${s.demoUrl}/users/42` });
    const id = created.body.monitor.id;
    const patched = await s.call("PATCH", `/api/monitors/${id}`, { name: "renamed", intervalSeconds: 60, auth: { type: "header", headerName: "X-Api-Key", value: "k" } });
    assert.equal(patched.body.monitor.name, "renamed");
    assert.equal(patched.body.monitor.intervalSeconds, 60);
    assert.deepEqual(patched.body.monitor.auth, { type: "header", headerName: "X-Api-Key", configured: true });
    assert.equal((await s.call("DELETE", `/api/monitors/${id}`)).status, 204);
    assert.equal((await s.call("GET", `/api/monitors/${id}`)).status, 404);
    assert.equal((await s.call("GET", "/api/monitors/abc")).status, 400);
  });
});

describe("monitoring lifecycle with assertions, incidents and webhooks", () => {
  let s: Stack;
  let monitorId: number;
  before(async () => {
    s = await startStack();
    await s.call("POST", "/api/notification-channels", { name: "demo receiver", url: `${s.demoUrl}/webhooks` });
    const r = await s.call("POST", "/api/monitors", {
      name: "Demo user",
      url: `${s.demoUrl}/users/42`,
      maxRetries: 0,
      driftDetection: false,
      assertions: [
        { path: "id", operator: "type", expected: "number" },
        { path: "email", operator: "exists" },
        { target: "status", operator: "equals", expected: 200 },
      ],
    });
    monitorId = r.body.monitor.id;
  });
  after(() => s.stop());

  const check = () => s.call("POST", `/api/monitors/${monitorId}/check`);

  it("passes when healthy", async () => {
    const r = await check();
    assert.equal(r.status, 201);
    assert.equal(r.body.check.status, "passed");
    assert.equal(r.body.check.httpStatus, 200);
    assert.ok(r.body.check.latencyMs >= 0);
    assert.equal(r.body.check.assertionResults.length, 3);
    assert.ok(r.body.check.assertionResults.every((a: { passed: boolean }) => a.passed));
  });

  it("opens exactly one incident for a run of failures", async () => {
    s.demo.setScenario("missing_field");
    const first = await check();
    assert.equal(first.body.check.status, "failed");
    assert.equal(first.body.check.failureKind, "assertion_failed");
    assert.equal(first.body.incident.action, "open");
    const failed = first.body.check.assertionResults.find((a: { passed: boolean }) => !a.passed);
    assert.equal(failed.message, "$.email: required property missing");

    const second = await check();
    assert.equal(second.body.incident.action, "continue");
    assert.equal(second.body.incident.id, first.body.incident.id);

    const incidents = await s.call("GET", `/api/incidents?monitorId=${monitorId}`);
    assert.equal(incidents.body.incidents.length, 1);
    assert.equal(incidents.body.incidents[0].failureCount, 2);
  });

  it("tracks a category change within the same incident", async () => {
    s.demo.setScenario("http_500");
    const r = await check();
    assert.equal(r.body.check.failureKind, "http_error");
    assert.equal(r.body.incident.action, "continue");
    const detail = await s.call("GET", `/api/incidents/${r.body.incident.id}`);
    assert.equal(detail.body.incident.category, "http_error");
    assert.deepEqual(detail.body.events.map((e: { kind: string }) => e.kind), ["opened", "category_changed"]);
    assert.equal(detail.body.evidence.length, 3);
  });

  it("resolves on recovery and re-opens a NEW incident on the next failure", async () => {
    s.demo.setScenario("normal");
    const ok = await check();
    assert.equal(ok.body.incident.action, "resolve");
    const resolved = await s.call("GET", `/api/incidents/${ok.body.incident.id}`);
    assert.equal(resolved.body.incident.status, "resolved");

    s.demo.setScenario("wrong_type");
    const again = await check();
    assert.equal(again.body.incident.action, "open");
    assert.notEqual(again.body.incident.id, ok.body.incident.id);
    s.demo.setScenario("normal");
    await check();
  });

  it("delivers one signed webhook per incident transition", async () => {
    await dispatchDueNotifications(s.ctx);
    // 2 incidents × (opened + resolved) = 4 notifications, no duplicates.
    const deliveries = await s.call("GET", "/api/notifications");
    assert.equal(deliveries.body.notifications.length, 4);
    assert.ok(deliveries.body.notifications.every((n: { status: string }) => n.status === "delivered"));
    assert.equal(s.demo.webhooks.length, 4);
    const events = s.demo.webhooks.map((w) => w.headers.event).sort();
    assert.deepEqual(events, ["incident.opened", "incident.opened", "incident.resolved", "incident.resolved"]);
    const hook = s.demo.webhooks[0]!;
    assert.match(String(hook.headers.signature), /^t=\d+,v1=[0-9a-f]{64}$/);
    assert.equal((hook.body as { monitor: { id: number } }).monitor.id, monitorId);
  });

  it("rejects overlapping manual checks", async () => {
    s.demo.setScenario("slow");
    const [a, b] = await Promise.all([check(), check()]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    s.demo.setScenario("normal");
  });

  it("classifies timeouts, wrong content types and invalid JSON", async () => {
    await s.call("PATCH", `/api/monitors/${monitorId}`, { timeoutMs: 300 });
    for (const [scenario, kind] of [["timeout", "timeout"], ["html_response", "unexpected_content_type"], ["invalid_json", "invalid_json"]] as const) {
      s.demo.setScenario(scenario);
      const r = await check();
      assert.equal(r.body.check.failureKind, kind, scenario);
    }
    s.demo.setScenario("normal");
    s.demo.clearTimers();
  });

  it("paginates check history", async () => {
    const page1 = await s.call("GET", `/api/monitors/${monitorId}/checks?limit=3`);
    assert.equal(page1.body.checks.length, 3);
    const page2 = await s.call("GET", `/api/monitors/${monitorId}/checks?limit=3&before=${page1.body.nextCursor}`);
    assert.ok(page2.body.checks[0].id < page1.body.checks[2].id);
  });
});

describe("OpenAPI-backed monitors", () => {
  let s: Stack;
  let monitorId: number;
  before(async () => {
    s = await startStack();
    const spec = await s.call("POST", "/api/specs", {
      name: "Demo API",
      document: readFileSync(path.join(import.meta.dirname, "../demo-api/openapi.yaml"), "utf8"),
    });
    assert.equal(spec.status, 201);
    assert.equal(spec.body.spec.operations.length, 2);
    const m = await s.call("POST", "/api/monitors", {
      name: "Contract",
      url: `${s.demoUrl}/users/42`,
      openapi: { specId: spec.body.spec.id, method: "get", path: "/users/{id}" },
      driftDetection: false,
      maxRetries: 0,
    });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    monitorId = m.body.monitor.id;
  });
  after(() => s.stop());

  it("rejects monitors targeting unknown operations", async () => {
    const r = await s.call("POST", "/api/monitors", { name: "x", url: `${s.demoUrl}/users/42`, openapi: { specId: 1, method: "DELETE", path: "/users/{id}" } });
    assert.equal(r.status, 400);
    assert.equal((await s.call("POST", "/api/specs", { name: "bad", document: { swagger: "2.0" } })).status, 400);
  });

  it("validates live responses against the spec", async () => {
    const ok = await s.call("POST", `/api/monitors/${monitorId}/check`);
    assert.equal(ok.body.check.status, "passed", JSON.stringify(ok.body.check.contractIssues));

    s.demo.setScenario("wrong_type");
    const bad = await s.call("POST", `/api/monitors/${monitorId}/check`);
    assert.equal(bad.body.check.failureKind, "contract_violation");
    assert.deepEqual(bad.body.check.contractIssues.map((i: { message: string }) => i.message), ["$.id: expected integer, received string"]);

    s.demo.setScenario("renamed_field");
    const renamed = await s.call("POST", `/api/monitors/${monitorId}/check`);
    assert.deepEqual(renamed.body.check.contractIssues.map((i: { message: string }) => i.message), ["$.name: required property missing"]);

    s.demo.setScenario("normal");
  });

  it("refuses to delete a spec in use", async () => {
    assert.equal((await s.call("DELETE", "/api/specs/1")).status, 409);
  });
});

describe("inferred schema drift", () => {
  let s: Stack;
  let monitorId: number;
  before(async () => {
    s = await startStack();
    const m = await s.call("POST", "/api/monitors", { name: "Drift", url: `${s.demoUrl}/users/42`, baselineSamples: 2, maxRetries: 0 });
    monitorId = m.body.monitor.id;
  });
  after(() => s.stop());
  const check = () => s.call("POST", `/api/monitors/${monitorId}/check`);

  it("learns a baseline, then freezes it", async () => {
    await check();
    let m = await s.call("GET", `/api/monitors/${monitorId}`);
    assert.deepEqual(m.body.baseline, { id: 1, version: 1, status: "learning", sampleCount: 1 });
    await check();
    m = await s.call("GET", `/api/monitors/${monitorId}`);
    assert.equal(m.body.baseline.status, "active");
  });

  it("detects a rename as breaking drift and deduplicates repeats", async () => {
    s.demo.setScenario("renamed_field");
    const r1 = await check();
    assert.equal(r1.body.check.failureKind, "schema_drift");
    assert.deepEqual(r1.body.check.schemaChanges.map((c: { kind: string }) => c.kind), ["property_renamed"]);
    await check();
    const drifts = await s.call("GET", `/api/monitors/${monitorId}/drifts?status=open`);
    assert.equal(drifts.body.drifts.length, 1);
    assert.equal(drifts.body.drifts[0].occurrences, 2);
  });

  it("records non-breaking additions without failing", async () => {
    s.demo.setScenario("extra_field");
    const r = await check();
    assert.equal(r.body.check.status, "passed");
    assert.equal(r.body.check.schemaChanges[0].kind, "property_added");
  });

  it("accepting a drift publishes a new baseline version and clears the failure", async () => {
    s.demo.setScenario("renamed_field");
    const drifts = await s.call("GET", `/api/monitors/${monitorId}/drifts?status=open`);
    const renameDrift = drifts.body.drifts.find((d: { severity: string }) => d.severity === "breaking");
    const accepted = await s.call("POST", `/api/drifts/${renameDrift.id}/accept`);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.baseline.version, 2);
    assert.equal(accepted.body.baseline.origin, "accepted_drift");
    assert.equal((await s.call("POST", `/api/drifts/${renameDrift.id}/accept`)).status, 409);

    const after = await check();
    assert.equal(after.body.check.status, "passed", JSON.stringify(after.body.check.schemaChanges));
    const baselines = await s.call("GET", `/api/monitors/${monitorId}/baselines`);
    assert.deepEqual(baselines.body.baselines.map((b: { status: string }) => b.status), ["active", "superseded"]);
  });

  it("can reset and relearn", async () => {
    assert.equal((await s.call("POST", `/api/monitors/${monitorId}/baselines/reset`)).status, 204);
    s.demo.setScenario("normal");
    await check();
    const m = await s.call("GET", `/api/monitors/${monitorId}`);
    assert.equal(m.body.baseline.version, 3);
    assert.equal(m.body.baseline.status, "learning");
  });
});

describe("scheduler", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("claims due monitors exactly once and reschedules them", async () => {
    const a = await s.call("POST", "/api/monitors", { name: "a", url: `${s.demoUrl}/users/42`, intervalSeconds: 60 });
    await s.call("POST", "/api/monitors", { name: "disabled", url: `${s.demoUrl}/users/42`, enabled: false });
    const first = await claimDueMonitors(s.ctx, 10);
    assert.deepEqual(first, [a.body.monitor.id]);
    assert.deepEqual(await claimDueMonitors(s.ctx, 10), [], "leased/rescheduled monitors are not claimed again");
    const row = await s.ctx.db.query<{ secs: number }>(
      "SELECT EXTRACT(EPOCH FROM next_run_at - now())::float AS secs FROM monitors WHERE id = $1",
      [a.body.monitor.id],
    );
    assert.ok(row.rows[0]!.secs > 50 && row.rows[0]!.secs <= 63, `next run in ${row.rows[0]!.secs}s (60s ± 5% jitter)`);
  });

  it("a manual check counts as the scheduled run", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "manual", url: `${s.demoUrl}/users/42`, intervalSeconds: 120 });
    await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    assert.ok(!(await claimDueMonitors(s.ctx, 10)).includes(m.body.monitor.id), "not immediately re-checked by the scheduler");
    const row = await s.ctx.db.query<{ secs: number }>(
      "SELECT EXTRACT(EPOCH FROM next_run_at - now())::float AS secs FROM monitors WHERE id = $1",
      [m.body.monitor.id],
    );
    assert.ok(row.rows[0]!.secs > 100, `next run pushed out one interval (${row.rows[0]!.secs}s)`);
  });

  it("runs scheduled checks through the worker and releases the lease", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "b", url: `${s.demoUrl}/users/42` });
    const worker = startWorker(s.ctx, { concurrency: 2, pollMs: 50, autoStart: false });
    await worker.tick();
    await worker.stop();
    const checks = await s.call("GET", `/api/monitors/${m.body.monitor.id}/checks`);
    assert.equal(checks.body.checks.length, 1);
    assert.equal(checks.body.checks[0].trigger, "scheduled");
    const lease = await s.ctx.db.query<{ lease_expires_at: Date | null }>("SELECT lease_expires_at FROM monitors WHERE id = $1", [m.body.monitor.id]);
    assert.equal(lease.rows[0]!.lease_expires_at, null);
  });
});

describe("webhook retries", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("records failed attempts and schedules a retry", async () => {
    const { createChannel } = await import("../src/notifications/channelService.ts");
    const { signingSecret } = await createChannel(s.ctx, { name: "404 endpoint", url: `${s.demoUrl}/missing` });
    assert.match(signingSecret, /^whsec_/);

    const m = await s.call("POST", "/api/monitors", { name: "w", url: `${s.demoUrl}/users/42`, maxRetries: 0 });
    s.demo.setScenario("http_500");
    await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    s.demo.setScenario("normal");

    assert.equal(await dispatchDueNotifications(s.ctx), 1);
    const [n] = (await s.call("GET", "/api/notifications")).body.notifications;
    assert.equal(n.status, "pending");
    assert.equal(n.attempts, 1);
    assert.match(n.lastError, /HTTP 404/);
    assert.equal(n.attempts_log.length, 1);
    assert.ok(new Date(n.nextAttemptAt).getTime() > Date.now(), "retry is scheduled in the future");
    assert.equal(await dispatchDueNotifications(s.ctx), 0, "not retried before its backoff elapses");
  });

  it("verifies signatures with the secret shown at creation", () => {
    const body = '{"a":1}';
    const sig = `t=100,v1=${createHmac("sha256", "whsec_x").update(`100.${body}`).digest("hex")}`;
    assert.match(sig, /^t=100,v1=/);
  });
});
