/**
 * Deprecation/Sunset headers, value drift (counts, never values), and the
 * opt-in hold-back of failures blamed on our own connection.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EXIT_CONTRACT_BROKEN, EXIT_OK, runCli } from "../src/cli/run.ts";
import { daysUntilSunset, describeDeprecation, parseDeprecation } from "../src/contract/deprecation.ts";
import { parseLockfile } from "../src/contract/lockfile.ts";
import { computeValueStats, detectValueDrift, describeValueDrift, type ValueStats } from "../src/contract/valueStats.ts";
import { startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
const DAY = 86_400_000;

describe("deprecation headers", () => {
  it("reads RFC 9745 dates, older 'true' and HTTP dates, and sunset-only announcements", () => {
    const sunset = "Wed, 01 Dec 2027 00:00:00 GMT";
    assert.deepEqual(parseDeprecation({ deprecation: "@1767225600", sunset, link: '<https://x.test/v2>; rel="deprecation"' }), {
      deprecated: true, since: "2026-01-01T00:00:00.000Z", sunset: "2027-12-01T00:00:00.000Z", link: "https://x.test/v2",
    });
    assert.deepEqual(parseDeprecation({ deprecation: "true" }), { deprecated: true, since: null, sunset: null, link: null });
    assert.equal(parseDeprecation({ deprecation: "Sun, 11 Nov 2026 23:59:59 GMT" })!.since, "2026-11-11T23:59:59.000Z");
    assert.equal(parseDeprecation({ sunset })!.deprecated, false, "a sunset alone is still an announcement");
    assert.equal(parseDeprecation({}), null);
    assert.equal(parseDeprecation({ deprecation: "false" }), null);
    assert.equal(parseDeprecation({ sunset: "soon" }), null, "an unreadable date announces nothing");
  });

  it("takes only a deprecation or sunset Link, and only http(s)", () => {
    const link = (l: string) => parseDeprecation({ deprecation: "true", link: l })!.link;
    assert.equal(link('<https://a.test/next>; rel="next", <https://a.test/sunset>; rel="sunset"'), "https://a.test/sunset");
    assert.equal(link('<javascript:alert(1)>; rel="deprecation"'), null);
    assert.equal(link('<https://a.test/x>; rel="alternate"'), null);
  });

  it("says when it stops working", () => {
    const now = Date.UTC(2027, 0, 1);
    const n = parseDeprecation({ deprecation: "true", sunset: new Date(now + 43 * DAY).toUTCString() })!;
    assert.equal(daysUntilSunset(n, now), 43);
    assert.match(describeDeprecation(n, now), /^Deprecated; it stops working on 2027-02-13 \(in 43 days\)\.$/);
    assert.match(describeDeprecation({ ...n, sunset: new Date(now - DAY).toISOString() }, now), /has passed/);
  });
});

describe("value statistics", () => {
  it("counts presence, nulls and empties per path, and keeps no values", () => {
    const s = computeValueStats({ name: "Alex", email: null, roles: [], tags: ["a", ""], nested: { x: {} } })!;
    assert.deepEqual(s["$.email"], { n: 1, null: 1, empty: 0 });
    assert.deepEqual(s["$.roles"], { n: 1, null: 0, empty: 1 });
    assert.deepEqual(s["$.tags[*]"], { n: 2, null: 0, empty: 1 });
    assert.deepEqual(s["$.nested.x"], { n: 1, null: 0, empty: 1 });
    assert.ok(!JSON.stringify(s).includes("Alex"), "no values");
  });

  it("finds a field that started arriving empty, outermost path only", () => {
    const normal: ValueStats = computeValueStats({ items: [{ id: 1 }], email: "a@b" })!;
    const emptied: ValueStats = computeValueStats({ items: [], email: "a@b" })!;
    const history = [...Array(10).fill(emptied), ...Array(25).fill(normal)];
    const { findings } = detectValueDrift(history);
    assert.deepEqual(findings.map((f) => [f.path, f.kind]), [["$.items", "became_empty"]]);
    assert.equal(describeValueDrift(findings[0]!), "$.items is now empty in 100% of responses (was 0%)");
    assert.deepEqual(detectValueDrift(Array(35).fill(normal)).findings, [], "steady values: nothing");
    assert.deepEqual(detectValueDrift([...Array(10).fill(emptied), ...Array(5).fill(normal)]).findings, [], "not enough history yet");
  });
});

describe("signals end to end", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());
  const check = (id: number) => s.call("POST", `/api/monitors/${id}/check`);

  it("records a deprecation once, shows it, and clears it when the headers go away", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "Old API", url: `${s.demoUrl}/users/42`, maxRetries: 0 });
    const id = m.body.monitor.id;
    s.demo.setScenario("deprecated");
    try {
      const r = await check(id);
      assert.equal(r.body.check.status, "passed", "an announcement is not a failure");
      await check(id);
      const mon = await s.call("GET", `/api/monitors/${id}`);
      assert.equal(mon.body.monitor.deprecation.deprecated, true);
      assert.equal(mon.body.monitor.deprecation.link, "https://demo.example/docs/migrate-to-v2");
      const dash = await s.call("GET", "/api/dashboard");
      assert.ok(dash.body.monitors.find((x: { id: number }) => x.id === id).deprecation.sunset);
      const activity = await s.call("GET", "/api/activity");
      assert.equal(activity.body.items.filter((i: { type: string; monitorId: number }) => i.type === "deprecation.announced" && i.monitorId === id).length, 1);
    } finally {
      s.demo.setScenario("normal");
    }
    await check(id);
    assert.equal((await s.call("GET", `/api/monitors/${id}`)).body.monitor.deprecation, null);
  });

  it("lock verify reports a sunset, and --fail-on-sunset fails within the window", async () => {
    const files = new Map<string, string>();
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await runCli(argv, {
        out: (l) => out.push(l), err: (l) => out.push(l), env: {},
        readFile: (p) => { const t = files.get(p); if (t === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return t; },
        writeFile: (p, t) => void files.set(p, t),
      });
      return { code, out: out.join("\n") };
    };
    const host = new URL(s.demoUrl).host;
    assert.equal((await run("lock", "add", "Old", `${s.demoUrl}/users/42`, "--samples", "1")).code, EXIT_OK);
    assert.ok(parseLockfile(files.get("readback.lock.json")!).apis.old);
    s.demo.setScenario("deprecated");
    try {
      const plain = await run("lock", "verify", "--allow-host", host);
      assert.equal(plain.code, EXIT_OK, plain.out);
      assert.match(plain.out, /NOTICE +Deprecated; it stops working on .* \(in (29|30) days\)\. See https:\/\/demo\.example/);
      const strict = await run("lock", "verify", "--allow-host", host, "--fail-on-sunset", "60");
      assert.equal(strict.code, EXIT_CONTRACT_BROKEN);
      assert.match(strict.out, /SUNSET/);
      assert.match(strict.out, /stops working within 60 days/);
      assert.equal((await run("lock", "verify", "--allow-host", host, "--fail-on-sunset", "7")).code, EXIT_OK);
    } finally {
      s.demo.setScenario("normal");
    }
  });

  it("opens a value-drift finding when a list starts arriving empty, and resolves it", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "Roles", url: `${s.demoUrl}/users/42`, maxRetries: 0 });
    const id = m.body.monitor.id;
    for (let i = 0; i < 25; i++) await check(id);
    s.demo.setScenario("empty_roles");
    try {
      for (let i = 0; i < 10; i++) {
        const r = await check(id);
        assert.notEqual(r.body.check.status, "failed", "same shape: not a failure");
      }
    } finally {
      s.demo.setScenario("normal");
    }
    let drifts = await s.call("GET", `/api/monitors/${id}/value-drifts`);
    assert.equal(drifts.body.valueDrifts.length, 1);
    assert.equal(drifts.body.valueDrifts[0].path, "$.roles");
    assert.equal(drifts.body.valueDrifts[0].kind, "became_empty");
    assert.equal(drifts.body.valueDrifts[0].status, "open");
    const stored = await s.ctx.db.query<{ value_stats: string }>("SELECT value_stats::text FROM checks WHERE monitor_id = $1 LIMIT 1", [id]);
    assert.ok(!stored.rows[0]!.value_stats.includes("Alex"), "counts only, never values");

    for (let i = 0; i < 10; i++) await check(id);
    drifts = await s.call("GET", `/api/monitors/${id}/value-drifts`);
    assert.equal(drifts.body.valueDrifts[0].status, "resolved");
  });

  it("holds back failures blamed on our own connection only when enabled", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "Held", url: `${s.demoUrl}/users/42`, maxRetries: 0, timeoutMs: 300 });
    const id = m.body.monitor.id;
    s.ctx.connectivity = async () => ({ checkedAt: new Date().toISOString(), reachable: false, slow: false, targets: [] });
    s.demo.setScenario("timeout");
    try {
      s.ctx.holdLocalFailures = true;
      const held = await check(id);
      assert.equal(held.body.check.diagnosis.verdict, "local");
      assert.equal(held.body.incident, null, "no incident while our connection is down");
      s.ctx.holdLocalFailures = false;
      const counted = await check(id);
      assert.equal(counted.body.incident?.action, "open", "default: counted as usual");
    } finally {
      s.demo.setScenario("normal");
      delete s.ctx.connectivity;
      delete s.ctx.holdLocalFailures;
    }
  });
});
