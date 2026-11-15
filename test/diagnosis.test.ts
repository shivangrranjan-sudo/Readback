/**
 * "Is it me or them?": per-phase request timings, the reference-site
 * connectivity probe, the diagnosis rules, and the verdict end to end
 * (stored on the check and carried into alerts).
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createConnectivityProbe, type ProbeResult } from "../src/monitoring/connectivity.ts";
import { diagnose, needsProbe, slowestPhase, typicalTimings, type DiagnosisInput } from "../src/monitoring/diagnosis.ts";
import { httpRequest, phaseTimings, RequestError, type HttpRequestOptions, type PhaseTimings } from "../src/monitoring/httpClient.ts";
import { formatSlack, type NotificationPayload } from "../src/notifications/format.ts";
import { createSsrfPolicy } from "../src/security/ssrf.ts";
import { startStack } from "./helpers.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;

const probe = (reachable: boolean, slow = false): ProbeResult => ({
  checkedAt: "2026-11-14T10:00:00.000Z",
  reachable,
  slow,
  targets: [
    { host: "ref-a.example", reachable, latencyMs: reachable ? (slow ? 2500 : 40) : null, error: reachable ? null : "timed out" },
    { host: "ref-b.example", reachable, latencyMs: reachable ? (slow ? 2600 : 55) : null, error: reachable ? null : "timed out" },
  ],
});
const timings = (over: Partial<PhaseTimings> = {}): PhaseTimings => ({
  dnsMs: 10, connectMs: 20, tlsMs: 30, waitMs: 100, downloadMs: 5, failedDuring: null, ...over,
});
const input = (over: Partial<DiagnosisInput>): DiagnosisInput => ({
  status: "failed", failureKind: "timeout", httpStatus: null, errorMessage: null, timings: null,
  host: "api.example.com", probe: null, typical: null, ...over,
});

/** A port nothing listens on: bind, note the port, close. */
async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise((r) => srv.close(r));
  return port;
}

describe("phase timings", () => {
  it("names the phase a request stopped in", () => {
    assert.equal(phaseTimings(0, {}, true, true).failedDuring, "dns");
    assert.equal(phaseTimings(0, { lookup: 5 }, true, true).failedDuring, "connect");
    assert.equal(phaseTimings(0, { lookup: 5, connect: 9 }, true, true).failedDuring, "tls");
    assert.equal(phaseTimings(0, { lookup: 5, connect: 9, tls: 20 }, true, true).failedDuring, "wait");
    assert.equal(phaseTimings(0, { lookup: 5, connect: 9, tls: 20, firstByte: 60 }, true, true).failedDuring, "download");
    // No DNS for an IP address, no TLS for plain HTTP.
    assert.equal(phaseTimings(0, {}, false, false).failedDuring, "connect");
    assert.equal(phaseTimings(0, { connect: 3 }, false, false).failedDuring, "wait");
  });

  it("turns marks into durations", () => {
    const t = phaseTimings(100, { lookup: 110, connect: 130, tls: 160, firstByte: 260, end: 265 }, true, true);
    assert.deepEqual(t, { dnsMs: 10, connectMs: 20, tlsMs: 30, waitMs: 100, downloadMs: 5, failedDuring: null });
    const plain = phaseTimings(0, { connect: 2, firstByte: 50, end: 51 }, false, false);
    assert.deepEqual(plain, { dnsMs: null, connectMs: 2, tlsMs: null, waitMs: 48, downloadMs: 1, failedDuring: null });
  });

  describe("on real requests", () => {
    let s: Stack;
    before(async () => (s = await startStack()));
    after(() => s.stop());
    const opts = (url: string, extra: Partial<HttpRequestOptions> = {}): HttpRequestOptions => ({
      url, method: "GET", timeoutMs: 5000, maxResponseBytes: 1 << 20, maxRedirects: 0, policy: s.ctx.policy, ...extra,
    });

    it("measures a completed request", async () => {
      const res = await httpRequest(opts(`${s.demoUrl}/users/42`));
      assert.equal(res.timings.failedDuring, null);
      assert.equal(res.timings.dnsMs, null, "IP address: no DNS");
      assert.equal(res.timings.tlsMs, null, "plain HTTP: no TLS");
      assert.equal(typeof res.timings.connectMs, "number");
      assert.equal(typeof res.timings.downloadMs, "number");
    });

    it("puts a slow server's time in 'wait'", async () => {
      s.demo.setScenario("slow");
      try {
        const res = await httpRequest(opts(`${s.demoUrl}/users/42`));
        assert.ok(res.timings.waitMs! >= 500, `wait ${res.timings.waitMs} ms`);
        assert.ok(res.timings.connectMs! < 200);
      } finally {
        s.demo.setScenario("normal");
      }
    });

    it("says a timeout happened while waiting for the server", async () => {
      s.demo.setScenario("timeout");
      try {
        const err = await httpRequest(opts(`${s.demoUrl}/users/42`, { timeoutMs: 300 })).catch((e) => e);
        assert.ok(err instanceof RequestError);
        assert.equal(err.kind, "timeout");
        assert.equal(err.timings?.failedDuring, "wait");
        assert.match(err.message, /waiting for the server to respond/);
      } finally {
        s.demo.setScenario("normal");
      }
    });

    it("says an unknown host failed while looking up the address", async () => {
      const err = await httpRequest(opts("http://no-such-host.invalid/")).catch((e) => e);
      assert.ok(err instanceof RequestError);
      assert.equal(err.kind, "network_error");
      assert.equal(err.timings?.failedDuring, "dns");
      const d = diagnose(input({ failureKind: "network_error", timings: err.timings, probe: probe(true), host: "no-such-host.invalid" }))!;
      assert.match(d.summary, /could not be looked up/);
    });

    it("says a refused connection failed while connecting", async () => {
      const port = await closedPort();
      const err = await httpRequest(opts(`http://127.0.0.1:${port}/`, { policy: createSsrfPolicy([`127.0.0.1:${port}`]) })).catch((e) => e);
      assert.ok(err instanceof RequestError);
      assert.equal(err.kind, "network_error");
      assert.equal(err.timings?.failedDuring, "connect");
    });
  });
});

describe("connectivity probe", () => {
  let server: Server;
  let url: string;
  before(async () => {
    server = createServer((_req, res) => res.writeHead(204).end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  after(() => new Promise((r) => server.close(r)));

  it("is reachable when any reference site answers, whatever its status", async () => {
    const dead = `http://127.0.0.1:${await closedPort()}/`;
    const policy = createSsrfPolicy([new URL(url).host, new URL(dead).host]);
    const result = await createConnectivityProbe({ urls: [dead, url], policy })();
    assert.equal(result.reachable, true);
    assert.equal(result.slow, false);
    assert.deepEqual(result.targets.map((t) => t.reachable), [false, true]);
    assert.ok(result.targets.every((t) => !t.host.includes("/")), "hosts only, no paths");
  });

  it("is unreachable when no reference site answers", async () => {
    const dead = `http://127.0.0.1:${await closedPort()}/`;
    const result = await createConnectivityProbe({ urls: [dead], policy: createSsrfPolicy([new URL(dead).host]) })();
    assert.equal(result.reachable, false);
  });

  it("shares one result between checks failing at the same time", async () => {
    let calls = 0;
    let clock = 0;
    const p = createConnectivityProbe({
      urls: ["https://a.example/", "https://b.example/"],
      policy: createSsrfPolicy(),
      now: () => clock,
      request: async () => {
        calls++;
        return { status: 204, headers: {}, body: Buffer.alloc(0), finalUrl: "", redirects: [], latencyMs: 30, ttfbMs: 30, timings: timings() };
      },
    });
    await Promise.all([p(), p(), p()]);
    assert.equal(calls, 2, "one request per reference site, not per caller");
    clock = 31_000;
    await p();
    assert.equal(calls, 4, "re-checked once the cached result is old");
  });
});

describe("diagnosis rules", () => {
  it("only asks the reference sites when the API wasn't reached, or was slow", () => {
    assert.equal(needsProbe({ status: "failed", failureKind: "timeout" }), true);
    assert.equal(needsProbe({ status: "failed", failureKind: "network_error" }), true);
    assert.equal(needsProbe({ status: "degraded", failureKind: "latency_anomaly" }), true);
    assert.equal(needsProbe({ status: "failed", failureKind: "http_error" }), false);
    assert.equal(needsProbe({ status: "failed", failureKind: "schema_drift" }), false);
    assert.equal(needsProbe({ status: "passed", failureKind: null }), false);
  });

  it("has nothing to say about a passing check", () => {
    assert.equal(diagnose(input({ status: "passed", failureKind: null })), null);
  });

  it("blames their side whenever the API answered", () => {
    const d = diagnose(input({ failureKind: "http_error", httpStatus: 503 }))!;
    assert.equal(d.verdict, "remote");
    assert.match(d.summary, /HTTP 503/);
    assert.equal(d.evidence, "strong", "an answer from their server is a direct measurement");
    assert.match(d.reasons[0]!, /network path works/);
    assert.match(diagnose(input({ failureKind: "http_error", httpStatus: 429 }))!.summary, /rate-limiting/);
    assert.match(diagnose(input({ failureKind: "http_error", httpStatus: 401 }))!.summary, /credentials/);
    assert.equal(diagnose(input({ failureKind: "schema_drift", httpStatus: 200 }))!.verdict, "remote");
    assert.equal(diagnose(input({ failureKind: "contract_violation", httpStatus: 200 }))!.verdict, "remote");
  });

  it("blames your side when the reference sites are unreachable too", () => {
    const d = diagnose(input({ failureKind: "timeout", timings: timings({ failedDuring: "connect" }), probe: probe(false) }))!;
    assert.equal(d.verdict, "local");
    assert.match(d.summary, /couldn't reach anything/);
    assert.equal(d.evidence, "strong");
    assert.ok(d.reasons.some((r) => /ref-a\.example did not answer/.test(r)));
  });

  it("uses the failed phase when your connection works", () => {
    const at = (failedDuring: PhaseTimings["failedDuring"], kind: "timeout" | "network_error" = "timeout") =>
      diagnose(input({ failureKind: kind, timings: timings({ failedDuring }), probe: probe(true) }))!;
    assert.match(at("dns", "network_error").summary, /could not be looked up/);
    assert.match(at("connect", "network_error").summary, /isn't accepting connections/);
    assert.match(at("tls", "network_error").summary, /TLS/);
    assert.match(at("wait").summary, /didn't answer in time/);
    for (const phase of ["dns", "connect", "tls", "wait", "download"] as const) assert.equal(at(phase).verdict, "remote");
  });

  it("says 'unclear' instead of guessing", () => {
    assert.equal(diagnose(input({ failureKind: "timeout" }))!.verdict, "unclear", "no reference check made");
    assert.equal(diagnose(input({ failureKind: "timeout", probe: probe(true, true) }))!.verdict, "unclear", "our connection is slow too");
    assert.equal(diagnose(input({ failureKind: "setup_failed", probe: probe(true) }))!.verdict, "unclear");
  });

  it("calls blocked destinations and bad configuration Readback's own doing", () => {
    assert.equal(diagnose(input({ failureKind: "blocked" }))!.verdict, "config");
    assert.equal(diagnose(input({ failureKind: "configuration_error" }))!.verdict, "config");
  });

  it("blames the wake-up when a check right after Readback resumed is slow in the network steps", () => {
    const typical = typicalTimings(Array.from({ length: 6 }, () => timings({ dnsMs: 30, connectMs: 40, tlsMs: 60, waitMs: 300 })))!;
    // The real case: 7 s after a laptop woke from 2.3 hours of sleep, DNS took 1,775 ms;
    // the reference sites answered, but slowly (1.4-1.7 s).
    const wake = input({
      status: "degraded", failureKind: "latency_anomaly", typical,
      timings: timings({ dnsMs: 1775, connectMs: 831, tlsMs: 1048, waitMs: 270 }),
      resumed: { secondsAgo: 7, gapSeconds: 8195 },
    });
    const d = diagnose(wake)!;
    assert.equal(d.verdict, "local");
    // One signal (the wake-up): "Probably". With slow reference sites as well, two signals agree: strong.
    assert.match(d.summary, /^Probably your side: this computer's connection was still waking up; looking up the address took 1775 ms \(usually 30 ms\)\. Readback had resumed 7 seconds earlier after 2\.3 hours without monitoring\.$/);
    assert.equal(d.evidence, "moderate");
    const both = diagnose({ ...wake, probe: probe(true, true) })!;
    assert.equal(both.evidence, "strong");
    assert.match(both.summary, /^Your side: /);

    // Their server being slow is still their server, wake-up or not.
    assert.equal(diagnose({ ...wake, timings: timings({ waitMs: 2400 }) })!.verdict, "remote");
    // Long after resuming, the normal rules apply.
    assert.equal(diagnose({ ...wake, resumed: { secondsAgo: 600, gapSeconds: 8195 } })!.verdict, "unclear");
  });

  it("counts reference sites answering in over a second as slow", () => {
    const typical = typicalTimings(Array.from({ length: 6 }, () => timings({ dnsMs: 30 })))!;
    const p: ProbeResult = { ...probe(true), slow: true, targets: [{ host: "a", reachable: true, latencyMs: 1692, error: null }, { host: "b", reachable: true, latencyMs: 1448, error: null }] };
    const d = diagnose(input({ status: "degraded", failureKind: "latency_anomaly", typical, timings: timings({ dnsMs: 1500 }), probe: p }))!;
    assert.equal(d.verdict, "local");
  });

  it("judges the reference sites against their usual speed, not a fixed limit", () => {
    const typical = typicalTimings(Array.from({ length: 6 }, () => timings({ dnsMs: 30, connectMs: 40, tlsMs: 70, waitMs: 280 })))!;
    // The live case (#295): handshake 261 ms (usually 71), reference sites 677/893 ms; they usually take ~130 ms.
    const refs = (a: number, b: number): ProbeResult => ({ ...probe(true), targets: [
      { host: "ref-a.example", reachable: true, latencyMs: a, error: null },
      { host: "ref-b.example", reachable: true, latencyMs: b, error: null },
    ] });
    const slowTls = input({ status: "degraded", failureKind: "latency_anomaly", typical, timings: timings({ dnsMs: 30, connectMs: 40, tlsMs: 261, waitMs: 280 }) });
    const ours = diagnose({ ...slowTls, probe: refs(677, 893), probeTypicalMs: 130 })!;
    assert.equal(ours.verdict, "local");
    assert.ok(ours.reasons.some((r) => /usually answer in about 130 ms; this time the fastest took 677 ms/.test(r)));
    // The same references with no history to compare against: not slow (under 1 s), so it's on the way to them.
    assert.equal(diagnose({ ...slowTls, probe: refs(677, 893) })!.verdict, "remote");
    // A mild wobble (263 ms vs 130) is not a slow connection.
    assert.equal(diagnose({ ...slowTls, probe: refs(263, 443), probeTypicalMs: 130 })!.verdict, "remote");
  });

  it("calls a sluggish connection 'your side' when the slowness is spread over the network steps", () => {
    const typical = typicalTimings(Array.from({ length: 6 }, () => timings({ dnsMs: 34, connectMs: 250, tlsMs: 270, waitMs: 240 })))!;
    const refs = (ms: number): ProbeResult => ({ ...probe(true), targets: [{ host: "ref.example", reachable: true, latencyMs: ms, error: null }] });
    // The live case (#478): DNS 1164 (usually 34), connect 848 (250), TLS 395 (270); references 330 ms, usually ~140.
    const all = input({ status: "degraded", failureKind: "latency_anomaly", typical, timings: timings({ dnsMs: 1164, connectMs: 848, tlsMs: 395, waitMs: 244 }), probe: refs(330), probeTypicalMs: 142 });
    assert.equal(diagnose(all)!.verdict, "local");
    // One slow step on one host, references only a little slower: still on the way to them.
    const one = input({ status: "degraded", failureKind: "latency_anomaly", typical, timings: timings({ dnsMs: 34, connectMs: 780, tlsMs: 270, waitMs: 240 }), probe: refs(200), probeTypicalMs: 142 });
    assert.equal(diagnose(one)!.verdict, "remote");
    // The same spread-out slowness with references at their usual speed: not enough to blame you.
    assert.notEqual(diagnose({ ...all, probe: refs(150) })!.verdict, "local");
  });

  it("notes when the same slow step keeps recurring", () => {
    const typical = typicalTimings(Array.from({ length: 6 }, () => timings({ connectMs: 244 })))!;
    const d = diagnose(input({ status: "degraded", failureKind: "latency_anomaly", typical, timings: timings({ connectMs: 780 }), probe: probe(true), recurrences: 2 }))!;
    assert.equal(d.verdict, "remote");
    assert.ok(d.reasons.some((r) => /happened 2 more times in the last 7 days: the slow step was connecting each time/.test(r)));
    assert.equal(d.evidence, "strong", "a repeating pattern makes it strong");
    assert.match(d.summary, /^Their side, on the way/);
  });

  it("finds which phase made a slow check slow", () => {
    const typical = typicalTimings(Array.from({ length: 7 }, (_, i) => timings({ waitMs: 100 + i })))!;
    assert.equal(typical.wait, 103, "median");
    assert.equal(typical.connect, 20);
    assert.equal(typicalTimings([timings()]), null, "needs at least 5 samples");

    const serverSlow = diagnose(input({ status: "degraded", failureKind: "latency_anomaly", timings: timings({ waitMs: 2400 }), typical, probe: probe(true) }))!;
    assert.equal(serverSlow.verdict, "remote");
    assert.equal(serverSlow.slowestPhase?.phase, "wait");
    assert.match(serverSlow.summary, /waiting for their server took 2400 ms \(usually 103 ms\)/);

    const netSlow = { status: "degraded" as const, failureKind: "latency_anomaly" as const, timings: timings({ connectMs: 900 }), typical };
    assert.equal(diagnose(input({ ...netSlow, probe: probe(true, true) }))!.verdict, "local", "references slow too: our network");
    const onTheWay = diagnose(input({ ...netSlow, probe: probe(true) }))!;
    assert.equal(onTheWay.verdict, "remote", "references fine: the delay is in reaching them");
    assert.match(onTheWay.summary, /^Probably their side, on the way to their servers: connecting took 900 ms/);
    assert.equal(onTheWay.evidence, "moderate");
    // Slow address lookup with a fine connection: their DNS or your resolver; said honestly.
    assert.equal(diagnose(input({ ...netSlow, timings: timings({ dnsMs: 900 }), probe: probe(true) }))!.verdict, "unclear");
    assert.equal(slowestPhase(timings({ connectMs: 900 }), typical)?.phase, "connect");
  });
});

describe("diagnosis end to end", () => {
  let s: Stack;
  before(async () => (s = await startStack()));
  after(() => s.stop());

  it("stores timings and a verdict on the check, and puts the verdict in the alert", async () => {
    const { createChannel } = await import("../src/notifications/channelService.ts");
    await createChannel(s.ctx, { name: "receiver", url: `${s.demoUrl}/webhooks` });
    s.ctx.connectivity = async () => probe(false);
    const m = await s.call("POST", "/api/monitors", { name: "down", url: `${s.demoUrl}/users/42`, maxRetries: 0, timeoutMs: 300 });
    s.demo.setScenario("timeout");
    try {
      const r = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
      const check = r.body.check;
      assert.equal(check.failureKind, "timeout");
      assert.equal(check.timings.failedDuring, "wait");
      assert.equal(check.diagnosis.verdict, "local");
      assert.equal(check.verdict, "local");
      assert.equal(check.previousStatus, null);

      const n = await s.ctx.db.query<{ payload: NotificationPayload }>("SELECT payload FROM notifications WHERE event = 'incident.opened'");
      assert.equal(n.rows[0]!.payload.check.diagnosis?.verdict, "local");
      const slack = JSON.stringify(formatSlack(n.rows[0]!.payload));
      assert.match(slack, /Likely cause/);

      const incident = await s.call("GET", `/api/incidents/${r.body.incident.id}`);
      assert.equal(incident.body.evidence[0].verdict, "local");
    } finally {
      s.demo.setScenario("normal");
      delete s.ctx.connectivity;
    }
  });

  it("doesn't need the reference sites when the API answered", async () => {
    let asked = 0;
    s.ctx.connectivity = async () => {
      asked++;
      return probe(true);
    };
    const m = await s.call("POST", "/api/monitors", { name: "errors", url: `${s.demoUrl}/users/42`, maxRetries: 0 });
    s.demo.setScenario("http_500");
    try {
      const r = await s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
      assert.equal(r.body.check.diagnosis.verdict, "remote");
      assert.equal(asked, 0);
    } finally {
      s.demo.setScenario("normal");
      delete s.ctx.connectivity;
    }
  });

  it("recognises the network waking up after a gap, end to end", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "wake", url: "https://wake.example/", maxRetries: 0 });
    const id = m.body.monitor.id;
    const respond = (latencyMs: number, dnsMs: number) => async () => ({
      status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"ok":true}'), finalUrl: "https://wake.example/",
      redirects: [], latencyMs, ttfbMs: latencyMs - 5,
      timings: { dnsMs, connectMs: 20, tlsMs: 30, waitMs: 60, downloadMs: 5, failedDuring: null },
    });
    try {
      s.ctx.httpRequest = respond(120, 10);
      for (let i = 0; i < 22; i++) await s.call("POST", `/api/monitors/${id}/check`);
      await s.ctx.db.query("INSERT INTO observation_gaps (started_at, ended_at) VALUES (now() - interval '2 hours', now() - interval '20 seconds')");
      s.ctx.httpRequest = respond(1900, 1700);
      const woke = await s.call("POST", `/api/monitors/${id}/check`);
      assert.equal(woke.body.check.status, "degraded");
      assert.equal(woke.body.check.diagnosis.verdict, "local");
      assert.match(woke.body.check.diagnosis.summary, /still waking up/);
      assert.match(woke.body.check.diagnosis.summary, /after 2 hours without monitoring/);
    } finally {
      delete s.ctx.httpRequest;
      await s.ctx.db.query("DELETE FROM observation_gaps");
    }
  });

  it("learns the reference sites' usual speed and counts recurring slow steps, end to end", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "patterns", url: "https://patterns.example/", maxRetries: 0 });
    const id = m.body.monitor.id;
    const respond = (latencyMs: number, connectMs: number) => async () => ({
      status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"ok":true}'), finalUrl: "https://patterns.example/",
      redirects: [], latencyMs, ttfbMs: latencyMs - 5,
      timings: { dnsMs: 10, connectMs, tlsMs: 30, waitMs: 60, downloadMs: 5, failedDuring: null },
    });
    let n = 0;
    const refs = (ms: number): ProbeResult => ({ ...probe(true), checkedAt: new Date(Date.now() + n++).toISOString(), targets: [{ host: "ref.example", reachable: true, latencyMs: ms, error: null }] });
    try {
      s.ctx.httpRequest = respond(120, 15);
      for (let i = 0; i < 22; i++) await s.call("POST", `/api/monitors/${id}/check`);
      // Five earlier slow checks whose reference sites answered in ~120 ms establish "usual".
      s.ctx.httpRequest = respond(1500, 1300);
      s.ctx.connectivity = async () => refs(120);
      for (let i = 0; i < 5; i++) {
        const r = await s.call("POST", `/api/monitors/${id}/check`);
        assert.equal(r.body.check.diagnosis.verdict, "remote", "connecting slow, references normal: on the way to them");
      }
      const last = await s.call("GET", `/api/checks/${(await s.call("GET", `/api/monitors/${id}/checks?limit=1`)).body.checks[0].id}`);
      assert.ok(last.body.check.diagnosis.reasons.some((r: string) => /happened 4 more times/.test(r)), "recurrence noted");
      // Now the references take 600 ms: 5x their usual speed, so it's our connection.
      s.ctx.connectivity = async () => refs(600);
      const ours = await s.call("POST", `/api/monitors/${id}/check`);
      assert.equal(ours.body.check.diagnosis.verdict, "local");
    } finally {
      delete s.ctx.httpRequest;
      delete s.ctx.connectivity;
    }
  });

  it("marks a one-off blip by its neighbours", async () => {
    const m = await s.call("POST", "/api/monitors", { name: "blip", url: `${s.demoUrl}/users/42`, maxRetries: 0 });
    const run = () => s.call("POST", `/api/monitors/${m.body.monitor.id}/check`);
    const release = () => s.ctx.db.query("UPDATE monitors SET lease_expires_at = NULL WHERE id = $1", [m.body.monitor.id]);
    await run();
    s.demo.setScenario("http_500");
    const bad = await run();
    s.demo.setScenario("normal");
    await release();
    await run();
    const detail = await s.call("GET", `/api/checks/${bad.body.check.id}`);
    assert.equal(detail.body.check.previousStatus, "passed");
    assert.equal(detail.body.check.nextStatus, "passed");
    assert.equal(detail.body.check.diagnosis.verdict, "remote");
    // Passing checks carry timings but no diagnosis.
    const ok = await s.call("GET", `/api/monitors/${m.body.monitor.id}/checks`);
    const passed = await s.call("GET", `/api/checks/${ok.body.checks[0].id}`);
    assert.equal(passed.body.check.diagnosis, null);
    assert.equal(typeof passed.body.check.timings.waitMs, "number");
  });
});
