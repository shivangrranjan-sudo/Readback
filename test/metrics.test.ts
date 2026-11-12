import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Counter, Histogram } from "../src/lib/metrics.ts";
import { API_TOKEN, startStack } from "./helpers.ts";

describe("metrics primitives", () => {
  it("renders counters with escaped labels", () => {
    const c = new Counter("x_total", "help");
    c.inc({ a: 'q"uote' });
    c.inc({ a: 'q"uote' }, 2);
    assert.match(c.render(), /x_total\{a="q\\"uote"\} 3/);
  });

  it("renders cumulative histogram buckets", () => {
    const h = new Histogram("d", "help", [0.1, 1]);
    h.observe(0.05);
    h.observe(0.5);
    h.observe(5);
    const out = h.render();
    assert.match(out, /d_bucket\{le="0.1"\} 1/);
    assert.match(out, /d_bucket\{le="1"\} 2/);
    assert.match(out, /d_bucket\{le="\+Inf"\} 3/);
    assert.match(out, /d_count 3/);
  });
});

describe("/metrics endpoint", () => {
  let s: Awaited<ReturnType<typeof startStack>>;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("requires the API token", async () => {
    assert.equal((await fetch(`${s.apiUrl}/metrics`)).status, 401);
  });

  it("exposes check, incident and scheduler metrics", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "x", url: `${s.demoUrl}/users/42`, maxRetries: 0 });
    s.demo.setScenario("http_500");
    await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    s.demo.setScenario("normal");

    const res = await fetch(`${s.apiUrl}/metrics`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
    const text = await res.text();
    assert.match(text, /contractpulse_monitors\{state="enabled"\} 1/);
    assert.match(text, /contractpulse_open_incidents 1/);
    assert.match(text, /contractpulse_checks_total\{failure_kind="http_error",status="failed",trigger="manual"\} \d+/);
    assert.match(text, /contractpulse_check_duration_seconds_count\{trigger="manual"\} \d+/);
    assert.match(text, /contractpulse_scheduler_lag_seconds \d/);
    assert.match(text, /contractpulse_http_requests_total\{method="POST",status="2xx"\} \d+/);
  });
});
