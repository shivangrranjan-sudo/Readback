/**
 * Slack/Discord alert formatting, live updates (SSE), monitors-as-code
 * import/export and the public status page.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import { createApp, type AppOptions } from "../src/http/app.ts";
import { dispatchDueNotifications } from "../src/notifications/dispatcher.ts";
import { escapeDiscord, escapeSlack, formatDelivery, formatDiscord, formatSlack, type NotificationPayload } from "../src/notifications/format.ts";
import { cached } from "../src/status/statusPage.ts";
import { API_TOKEN, startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
const SPEC = readFileSync(path.resolve(import.meta.dirname, "..", "demo-api", "openapi.yaml"), "utf8");

/** A second API server over the same stack, with non-default options. */
async function serve(s: Stack, options: Partial<AppOptions>) {
  const app = createApp(s.ctx, { apiToken: API_TOKEN, ...options });
  const server: Server = await new Promise((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async stop() {
      (app.locals.closeStreams as () => void)();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

const payload = (over: Partial<NotificationPayload> = {}): NotificationPayload => ({
  event: "incident.opened",
  incident: { id: 7, status: "open", category: "http_error", title: "Endpoint is returning HTTP errors", failureCount: 1, openedAt: "2026-01-02T03:04:05.000Z", resolvedAt: null },
  monitor: { id: 1, name: "Users API", url: "https://api.example.com/users/1" },
  check: { id: 99, status: "failed", failureKind: "http_error", errorMessage: "HTTP 500 (expected 2xx)", httpStatus: 500, latencyMs: 12 },
  ...over,
});

describe("alert formatting", () => {
  it("builds a Slack message with the key facts", () => {
    const m = formatSlack(payload()) as { text: string; attachments: { color: string; fields: { title: string; value: string }[] }[] };
    assert.match(m.text, /Incident #7 opened: Endpoint is returning HTTP errors/);
    assert.equal(m.attachments[0]!.color, "#d92d20");
    const fields = Object.fromEntries(m.attachments[0]!.fields.map((f) => [f.title, f.value]));
    assert.equal(fields.Monitor, "Users API");
    assert.equal(fields["HTTP status"], "500");
    assert.equal(fields.Detail, "HTTP 500 (expected 2xx)");
  });

  it("builds a Discord embed and reports duration on resolution", () => {
    const resolved = payload({
      event: "incident.resolved",
      incident: { ...payload().incident, status: "resolved", failureCount: 4, resolvedAt: "2026-01-02T03:09:10.000Z" },
    });
    const m = formatDiscord(resolved) as { allowed_mentions: { parse: string[] }; embeds: { title: string; color: number; fields: { name: string; value: string }[] }[] };
    assert.deepEqual(m.allowed_mentions, { parse: [] });
    assert.match(m.embeds[0]!.title, /resolved/);
    assert.equal(m.embeds[0]!.color, 0x12a150);
    const fields = Object.fromEntries(m.embeds[0]!.fields.map((f) => [f.name, f.value]));
    assert.equal(fields.Duration, "5m 5s");
    assert.equal(fields["Failed checks"], "4");
  });

  it("cannot be used to forge mentions or links in chat", () => {
    assert.equal(escapeSlack("<!channel> & <https://evil|click>"), "&lt;!channel&gt; &amp; &lt;https://evil|click&gt;");
    assert.ok(!escapeDiscord("@everyone [x](https://evil)").includes("@everyone"));
    assert.ok(!/\[x\]\(/.test(escapeDiscord("[x](https://evil)")));
    const hostile = payload({ monitor: { id: 1, name: "<!channel> @everyone", url: "https://a.example/x" } });
    assert.ok(!JSON.stringify(formatSlack(hostile)).includes("<!channel>"));
    assert.ok(!JSON.stringify(formatDiscord(hostile)).includes("@everyone"));
  });

  it("leaves generic webhooks as the plain event with delivery metadata", () => {
    const body = JSON.parse(formatDelivery("webhook", payload(), { deliveryId: 5, sentAt: "2026-01-02T00:00:00.000Z" }));
    assert.equal(body.event, "incident.opened");
    assert.equal(body.deliveryId, 5);
    assert.equal(body.monitor.name, "Users API");
  });
});

describe("Slack and Discord channels end to end", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("delivers each kind in its own format", async () => {
    for (const kind of ["slack", "discord", "webhook"]) {
      const r = await s.call("POST", "/api/notification-channels", { name: kind, kind, url: `${s.demoUrl}/webhooks` });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.channel.kind, kind);
    }
    assert.equal((await s.call("POST", "/api/notification-channels", { name: "x", kind: "pager", url: `${s.demoUrl}/webhooks` })).status, 400);

    const m = await s.call("POST", "/api/monitors", { name: "Orders <b>&</b>", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    s.demo.setScenario("http_500");
    await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    s.demo.setScenario("normal");
    assert.equal(await dispatchDueNotifications(s.ctx), 3);

    const got = (await (await fetch(`${s.demoUrl}/webhooks`)).json()) as { webhooks: { body: Record<string, any> }[] };
    const bodies = got.webhooks.map((w) => w.body);
    const slack = bodies.find((b) => typeof b.text === "string");
    const discord = bodies.find((b) => Array.isArray(b.embeds));
    const generic = bodies.find((b) => b.event === "incident.opened");
    assert.ok(slack && discord && generic, JSON.stringify(bodies));
    assert.match(slack.text, /Incident #\d+ opened/);
    assert.ok(JSON.stringify(slack).includes("Orders &lt;b&gt;&amp;&lt;/b&gt;"));
    assert.equal(discord.embeds[0].fields[0].name, "Monitor");
    assert.equal(generic.monitor.name, "Orders <b>&</b>");
  });
});

describe("live updates (Server-Sent Events)", () => {
  let s: Stack;
  let api: Awaited<ReturnType<typeof serve>>;
  before(async () => {
    s = await startStack();
    api = await serve(s, { liveUpdateIntervalMs: 40 });
  });
  after(async () => {
    await api.stop();
    await s.stop();
  });

  /** Read the stream until `predicate` matches the text received so far. */
  async function readUntil(res: Response, predicate: (text: string) => boolean, ms = 5000): Promise<string> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + ms;
    try {
      while (!predicate(text)) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`timed out; received: ${text}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out; received: ${text}`)), left)),
        ]);
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return text;
  }

  it("requires the API token", async () => {
    assert.equal((await fetch(`${api.url}/api/events`)).status, 401);
  });

  it("announces a change when a check is recorded", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "live", url: `${s.demoUrl}/users/42` });
    const controller = new AbortController();
    const res = await fetch(`${api.url}/api/events`, { headers: { authorization: `Bearer ${API_TOKEN}` }, signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);

    const reading = readUntil(res, (t) => t.includes("event: change"));
    await new Promise((r) => setTimeout(r, 150)); // let the stream take its reference reading
    await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    const text = await reading;
    controller.abort();

    assert.match(text, /event: ready/);
    const data = /event: change\ndata: (.*)\n/.exec(text);
    assert.ok(data, text);
    assert.ok((JSON.parse(data[1]!) as { changed: string[] }).changed.includes("checks"));
  });
});

describe("monitors as code (export / import)", () => {
  let s: Stack;
  before(async () => {
    s = await startStack();
    const spec = await s.call("POST", "/api/specs", { name: "demo-v1", document: SPEC });
    await s.call("POST", "/api/monitors", {
      name: "Users", url: `${s.demoUrl}/users/42`, intervalSeconds: 120,
      auth: { type: "bearer", token: "export-must-not-contain-this" },
      openapi: { specId: spec.body.spec.id, method: "GET", path: "/users/{id}" },
      assertions: [{ path: "id", operator: "exists" }],
    });
    await s.call("POST", "/api/monitors", { name: "Create", url: `${s.demoUrl}/users/42`, method: "POST", body: { a: 1 } });
  });
  after(() => s.stop());

  const exportYaml = async () => {
    const res = await fetch(`${s.apiUrl}/api/monitors/export`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /yaml/);
    return res.text();
  };

  it("exports configuration without secrets", async () => {
    const text = await exportYaml();
    assert.ok(!text.includes("export-must-not-contain-this"));
    const doc = parseYaml(text);
    assert.equal(doc.version, 1);
    assert.deepEqual(doc.monitors.map((m: { name: string }) => m.name), ["Users", "Create"]);
    assert.deepEqual(doc.monitors[0].openapi, { spec: "demo-v1", method: "GET", path: "/users/{id}" });
    assert.deepEqual(doc.monitors[1].body, { a: 1 }, "JSON bodies round-trip as JSON");
    assert.equal(doc.monitors[0].auth, undefined);
    assert.deepEqual(doc.omittedSecrets, [{ monitor: "Users", auth: "bearer" }]);
    const json = await s.call("GET", "/api/monitors/export?format=json");
    assert.equal(json.body.monitors.length, 2);
  });

  it("a dry run reports the plan and changes nothing", async () => {
    const doc = parseYaml(await exportYaml());
    doc.monitors[0].intervalSeconds = 60;
    doc.monitors.push({ name: "Brand new", url: `${s.demoUrl}/users` });
    const r = await s.call("POST", "/api/monitors/import", { document: doc, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { dryRun: true, created: ["Brand new"], updated: ["Users", "Create"], errors: [] });
    const list = await s.call("GET", "/api/monitors");
    assert.equal(list.body.count, 2);
    assert.equal(list.body.monitors[0].intervalSeconds, 120);
  });

  it("applies edits, creates new monitors and keeps stored secrets", async () => {
    const text = (await exportYaml()).replace("intervalSeconds: 120", "intervalSeconds: 60");
    const doc = parseYaml(text);
    doc.monitors.push({ name: "Brand new", url: `${s.demoUrl}/users` });
    const r = await s.call("POST", "/api/monitors/import", { document: JSON.stringify(doc) });
    assert.deepEqual([r.body.created, r.body.updated], [["Brand new"], ["Users", "Create"]]);

    const list = await s.call("GET", "/api/monitors");
    assert.equal(list.body.count, 3);
    const users = list.body.monitors.find((m: { name: string }) => m.name === "Users");
    assert.equal(users.intervalSeconds, 60);
    assert.deepEqual(users.auth, { type: "bearer", configured: true }, "auth survives an import that does not mention it");
    assert.equal(users.openapi.path, "/users/{id}");
    // The imported YAML string form works too, and is idempotent.
    const again = await s.call("POST", "/api/monitors/import", { document: await exportYaml() });
    assert.deepEqual(again.body.created, []);
    assert.equal((await s.call("GET", "/api/monitors")).body.count, 3);
  });

  it("rejects the whole document if any monitor is invalid", async () => {
    const before = (await s.call("GET", "/api/monitors")).body;
    const r = await s.call("POST", "/api/monitors/import", {
      document: {
        version: 1,
        monitors: [
          { name: "Fine", url: `${s.demoUrl}/users` },
          { name: "Bad interval", url: `${s.demoUrl}/users`, intervalSeconds: 1 },
          { name: "Internal", url: "http://169.254.169.254/latest/meta-data/" },
          { name: "No spec", url: `${s.demoUrl}/users`, openapi: { spec: "missing", method: "GET", path: "/users" } },
          { name: "Dup", url: `${s.demoUrl}/users` },
          { name: "Dup", url: `${s.demoUrl}/users` },
        ],
      },
    });
    assert.equal(r.status, 422);
    const failed = r.body.errors.map((e: { monitor: string }) => e.monitor).sort();
    assert.deepEqual(failed, ["Bad interval", "Dup", "No spec"]);
    assert.deepEqual(r.body.created, []);
    assert.deepEqual((await s.call("GET", "/api/monitors")).body, before);

    // Once the schema-level problems are fixed, destination policy is still enforced before any write.
    const ssrf = await s.call("POST", "/api/monitors/import", {
      document: { version: 1, monitors: [{ name: "Fine", url: `${s.demoUrl}/users` }, { name: "Internal", url: "http://169.254.169.254/latest/meta-data/" }] },
    });
    assert.equal(ssrf.status, 422);
    assert.deepEqual(ssrf.body.errors.map((e: { monitor: string }) => e.monitor), ["Internal"]);
    assert.deepEqual((await s.call("GET", "/api/monitors")).body, before);
  });

  it("rejects documents that are not exports", async () => {
    assert.equal((await s.call("POST", "/api/monitors/import", { document: "just: text" })).status, 400);
    assert.equal((await s.call("POST", "/api/monitors/import", { document: "{not json" })).status, 400);
    assert.equal((await s.call("POST", "/api/monitors/import", { document: { version: 2, monitors: [] } })).status, 400);
    assert.equal((await s.call("POST", "/api/monitors/import", {})).status, 400);
  });
});

describe("public status page", () => {
  let s: Stack;
  let pub: Awaited<ReturnType<typeof serve>>;
  before(async () => {
    s = await startStack();
    pub = await serve(s, { publicStatusPage: true });
  });
  after(async () => {
    await pub.stop();
    await s.stop();
  });

  it("is off by default", async () => {
    assert.equal((await fetch(`${s.apiUrl}/public/status`)).status, 404);
  });

  it("shows state and uptime without auth, and never leaks configuration", async () => {
    const healthy = await s.call("POST", "/api/monitors", { name: "Healthy API", url: `${s.demoUrl}/users?secret=query-value`, maxRetries: 0, driftDetection: false });
    const broken = await s.call("POST", "/api/monitors", { name: "Broken API", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    await s.call("POST", "/api/monitors", { name: "Paused API", url: `${s.demoUrl}/users`, enabled: false });
    await s.call("POST", "/api/monitors", { name: "Never checked", url: `${s.demoUrl}/users` });

    for (let i = 0; i < 3; i++) await s.call("POST", `/api/monitors/${healthy.body.monitor.id}/check`);
    await s.call("POST", `/api/monitors/${broken.body.monitor.id}/check`);
    s.demo.setScenario("http_500");
    for (let i = 0; i < 3; i++) await s.call("POST", `/api/monitors/${broken.body.monitor.id}/check`);
    s.demo.setScenario("normal");

    const res = await fetch(`${pub.url}/public/status`);
    assert.equal(res.status, 200);
    const raw = await res.text();
    const page = JSON.parse(raw);
    const by = Object.fromEntries(page.monitors.map((m: { name: string }) => [m.name, m]));

    assert.deepEqual(Object.keys(by).sort(), ["Broken API", "Healthy API", "Never checked"], "paused monitors are hidden");
    assert.equal(page.overall, "down");
    assert.equal(by["Healthy API"].state, "operational");
    assert.equal(by["Healthy API"].uptimePercent, 100);
    assert.equal(by["Broken API"].state, "down");
    assert.equal(by["Broken API"].uptimePercent, 25);
    assert.equal(by["Broken API"].incident.title, "Endpoint is returning HTTP errors");
    assert.equal(by["Never checked"].state, "unknown");
    assert.equal(by["Never checked"].uptimePercent, null);
    assert.equal(by["Healthy API"].daily.length, 30);
    assert.equal(by["Healthy API"].daily.at(-1).uptimePercent, 100);
    assert.equal(by["Healthy API"].daily[0].uptimePercent, null);
    assert.equal(page.recentIncidents[0].monitor, "Broken API");

    for (const secret of ["query-value", s.demoUrl, "127.0.0.1", "HTTP 500", "errorMessage", "\"id\""]) {
      assert.ok(!raw.includes(secret), `status page must not contain ${secret}`);
    }
  });

  it("counts rolled-up hours and raw checks exactly once", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "Rolled", url: `${s.demoUrl}/users`, maxRetries: 0, driftDetection: false });
    const id = m.body.monitor.id;
    await s.call("POST", `/api/monitors/${id}/check`);
    // Yesterday: 9 of 10 up, already rolled up — plus a raw check in that same
    // hour, which must not be counted a second time.
    await s.ctx.db.query(
      `INSERT INTO check_rollups (monitor_id, bucket_start, total, passed, degraded, failed, latency_count, latency_sum)
       VALUES ($1, date_trunc('hour', now() - interval '1 day'), 10, 8, 1, 1, 0, 0)`,
      [id],
    );
    await s.ctx.db.query(
      `INSERT INTO checks (monitor_id, trigger, status, started_at, finished_at)
       VALUES ($1, 'scheduled', 'failed', date_trunc('hour', now() - interval '1 day'), date_trunc('hour', now() - interval '1 day'))`,
      [id],
    );
    await new Promise((r) => setTimeout(r, 20));
    const fresh = await serve(s, { publicStatusPage: true }); // bypass the 10s cache
    const page = (await (await fetch(`${fresh.url}/public/status`)).json()) as { monitors: { name: string; uptimePercent: number }[] };
    await fresh.stop();
    // 9 up of 10 yesterday + 1 up of 1 today = 10/11.
    assert.equal(page.monitors.find((x) => x.name === "Rolled")!.uptimePercent, 90.91);
  });
});

describe("cached()", () => {
  it("shares one result within the TTL and never caches failures", async () => {
    let calls = 0;
    const get = cached(async () => ++calls, 10_000);
    assert.deepEqual(await Promise.all([get(), get(), get()]), [1, 1, 1]);

    let fail = true;
    const flaky = cached(async () => {
      if (fail) throw new Error("boom");
      return "ok";
    }, 10_000);
    await assert.rejects(flaky());
    fail = false;
    assert.equal(await flaky(), "ok");
  });
});

describe("dashboard summary and activity feed", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("reports 24h uptime, the latency series and the next run per monitor", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "Summary", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    const id = m.body.monitor.id;
    for (let i = 0; i < 3; i++) await s.call("POST", `/api/monitors/${id}/check`);
    s.demo.setScenario("http_500");
    await s.call("POST", `/api/monitors/${id}/check`);
    s.demo.setScenario("normal");

    const row = (await s.call("GET", "/api/dashboard")).body.monitors.find((x: { id: number }) => x.id === id);
    assert.equal(row.checks24h, 4);
    assert.equal(row.uptime24h, 75);
    assert.equal(row.recentLatencies.length, 4);
    assert.equal(row.recentStatuses.length, 4);
    assert.ok(row.recentLatencies.every((v: unknown) => typeof v === "number"));
    assert.ok(new Date(row.nextRunAt).getTime() > Date.now());

    const fresh = await s.call("POST", "/api/monitors", { name: "Never run", url: `${s.demoUrl}/users` });
    const empty = (await s.call("GET", "/api/dashboard")).body.monitors.find((x: { id: number }) => x.id === fresh.body.monitor.id);
    assert.deepEqual([empty.checks24h, empty.uptime24h, empty.recentLatencies], [0, null, []]);
  });

  it("lists what happened, newest first, across incidents, drifts, alerts, maintenance and monitors", async () => {
    await s.call("POST", "/api/notification-channels", { name: "hook", url: `${s.demoUrl}/webhooks` });
    const m = await s.call("POST", "/api/monitors", { name: "Feed", url: `${s.demoUrl}/users/42`, maxRetries: 0, baselineSamples: 1 });
    const id = m.body.monitor.id;
    await s.call("POST", `/api/monitors/${id}/check`); // learns the baseline
    s.demo.setScenario("renamed_field");
    await s.call("POST", `/api/monitors/${id}/check`); // drift + incident
    s.demo.setScenario("normal");
    await s.call("POST", `/api/monitors/${id}/check`); // resolves
    await dispatchDueNotifications(s.ctx);
    await s.call("POST", "/api/maintenance-windows", { monitorId: id, endsAt: new Date(Date.now() + 3_600_000).toISOString(), reason: "deploy" });

    const r = await s.call("GET", "/api/activity?limit=50");
    assert.equal(r.status, 200);
    const mine = r.body.items.filter((x: { monitorId: number }) => x.monitorId === id);
    const types = mine.map((x: { type: string }) => x.type);
    for (const t of ["monitor.created", "drift.detected", "incident.opened", "incident.resolved", "alert.delivered", "maintenance.started"]) {
      assert.ok(types.includes(t), `${t} in ${types}`);
    }
    const times = r.body.items.map((x: { at: string }) => new Date(x.at).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a), "newest first");
    assert.equal(mine.find((x: { type: string }) => x.type === "maintenance.started").title, "deploy");
    assert.equal(mine.find((x: { type: string }) => x.type === "drift.detected").title, "Breaking schema change");

    assert.equal((await s.call("GET", "/api/activity?limit=2")).body.items.length, 2);
    assert.equal((await s.call("GET", "/api/activity?limit=abc")).status, 400);
    assert.equal((await fetch(`${s.apiUrl}/api/activity`)).status, 401);
  });
});

describe("fleet timeline", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("returns every monitor's checks in the window, oldest first", async () => {
    const a = await s.call("POST", "/api/monitors", { name: "A", url: `${s.demoUrl}/users/42`, maxRetries: 0, driftDetection: false });
    const b = await s.call("POST", "/api/monitors", { name: "B", url: `${s.demoUrl}/users`, maxRetries: 0, driftDetection: false });
    await s.call("POST", `/api/monitors/${a.body.monitor.id}/check`);
    await s.call("POST", `/api/monitors/${b.body.monitor.id}/check`);
    s.demo.setScenario("http_500");
    await s.call("POST", `/api/monitors/${a.body.monitor.id}/check`);
    s.demo.setScenario("normal");
    // An old check outside the window is excluded.
    await s.ctx.db.query(
      "INSERT INTO checks (monitor_id, trigger, status, started_at, finished_at) VALUES ($1, 'scheduled', 'passed', now() - interval '3 hours', now() - interval '3 hours')",
      [a.body.monitor.id],
    );

    const r = await s.call("GET", "/api/timeline?minutes=60");
    assert.equal(r.status, 200);
    assert.equal(r.body.minutes, 60);
    assert.equal(r.body.checks.length, 3);
    assert.deepEqual(r.body.checks.map((c: { status: string }) => c.status), ["passed", "passed", "failed"]);
    const times = r.body.checks.map((c: { at: string }) => new Date(c.at).getTime());
    assert.deepEqual(times, [...times].sort((x, y) => x - y));
    assert.ok(new Date(r.body.from).getTime() < times[0]);

    assert.equal((await s.call("GET", "/api/timeline?minutes=240")).body.checks.length, 4);
    assert.equal((await s.call("GET", "/api/timeline?minutes=2")).status, 400);
  });
});
