import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { after, before, describe, it } from "node:test";
import { runCheck, type CheckTarget } from "../src/monitoring/checkRunner.ts";
import { httpRequest, RequestError, type HttpResponse } from "../src/monitoring/httpClient.ts";
import { blockedAddressReason, createSafeLookup, createSsrfPolicy, validateMonitorUrl } from "../src/security/ssrf.ts";
import { assertionListSchema } from "../src/contract/assertions.ts";

describe("SSRF address policy", () => {
  const blocked = [
    "127.0.0.1", "127.8.9.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::",
  ];
  const allowed = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"];

  for (const ip of blocked) it(`blocks ${ip}`, () => assert.ok(blockedAddressReason(ip), ip));
  for (const ip of allowed) it(`allows ${ip}`, () => assert.equal(blockedAddressReason(ip), null));

  it("rejects unsafe URLs", () => {
    for (const u of ["ftp://x.com/", "file:///etc/passwd", "gopher://x", "http://user:pw@x.com/", "not a url", "javascript:alert(1)"]) {
      assert.throws(() => validateMonitorUrl(u), u);
    }
  });
});

describe("DNS-level enforcement (rebinding defence)", () => {
  const policy = createSsrfPolicy();
  const fakeResolver = (answers: string[]) =>
    ((_host: string, _opts: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, answers.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))) as never;
  const lookup = (answers: string[], all = false) =>
    new Promise<{ err: Error | null; address: unknown }>((resolve) =>
      createSafeLookup(policy, "80", fakeResolver(answers))("evil.example", { all }, (err, address) => resolve({ err, address })),
    );

  it("refuses a hostname resolving to a private address", async () => {
    const r = await lookup(["10.0.0.5"]);
    assert.match(String(r.err), /resolves to/);
  });

  it("refuses when ANY answer is private (mixed records)", async () => {
    const r = await lookup(["8.8.8.8", "127.0.0.1"], true);
    assert.ok(r.err);
  });

  it("returns public answers in both callback styles", async () => {
    assert.equal((await lookup(["8.8.8.8"])).address, "8.8.8.8");
    assert.deepEqual((await lookup(["8.8.8.8"], true)).address, [{ address: "8.8.8.8", family: 4 }]);
  });
});

describe("HTTP client against a local server", () => {
  let server: http.Server;
  let base: string;
  let port: number;
  const routes: Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void> = {
    "/json": (_q, s) => s.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'),
    "/gzip": (_q, s) => s.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(zlib.gzipSync('{"zipped":true}')),
    "/big": (_q, s) => s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ x: "a".repeat(5000) })),
    "/bomb": (_q, s) => s.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(zlib.gzipSync("0".repeat(200_000))),
    "/slow": (_q, s) => void setTimeout(() => s.writeHead(200).end("{}"), 2000),
    "/redirect-internal": (_q, s) => s.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end(),
    "/redirect-local": (_q, s) => s.writeHead(302, { location: "/json" }).end(),
    "/echo-auth": (q, s) => s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ auth: q.headers.authorization ?? null })),
    "/flaky": (() => {
      let n = 0;
      return (_q: http.IncomingMessage, s: http.ServerResponse) => {
        n++;
        if (n % 2 === 1) s.writeHead(503).end();
        else s.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      };
    })(),
  };

  before(async () => {
    server = http.createServer((req, res) => (routes[req.url ?? ""] ?? ((_q, s) => s.writeHead(404).end()))(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const allow = () => createSsrfPolicy([`127.0.0.1:${port}`]);
  const req = (p: string, extra: Partial<Parameters<typeof httpRequest>[0]> = {}) =>
    httpRequest({ url: base + p, method: "GET", timeoutMs: 1000, maxResponseBytes: 1024 * 1024, maxRedirects: 0, policy: allow(), ...extra });

  it("blocks loopback unless explicitly allow-listed", async () => {
    await assert.rejects(req("/json", { policy: createSsrfPolicy() }), (e: RequestError) => e.kind === "blocked");
    const ok = await req("/json");
    assert.equal(ok.status, 200);
    assert.equal(ok.body.toString(), '{"ok":true}');
  });

  it("allow-list entries are port-specific", async () => {
    await assert.rejects(req("/json", { policy: createSsrfPolicy(["127.0.0.1:1"]) }), (e: RequestError) => e.kind === "blocked");
  });

  it("blocks 'localhost' by name", async () => {
    await assert.rejects(
      httpRequest({ url: `http://localhost:${port}/json`, method: "GET", timeoutMs: 1000, maxResponseBytes: 1e6, maxRedirects: 0, policy: createSsrfPolicy() }),
      (e: RequestError) => e.kind === "blocked",
    );
  });

  it("decompresses gzip", async () => {
    assert.equal((await req("/gzip")).body.toString(), '{"zipped":true}');
  });

  it("enforces the size limit, including after decompression (zip bomb)", async () => {
    await assert.rejects(req("/big", { maxResponseBytes: 1000 }), (e: RequestError) => e.kind === "response_too_large");
    await assert.rejects(req("/bomb", { maxResponseBytes: 10_000 }), (e: RequestError) => e.kind === "response_too_large");
  });

  it("times out", async () => {
    await assert.rejects(req("/slow", { timeoutMs: 200 }), (e: RequestError) => e.kind === "timeout" && /200 ms/.test(e.message));
  });

  it("does not follow redirects unless enabled, and re-validates every hop", async () => {
    assert.equal((await req("/redirect-local")).status, 302);
    const followed = await req("/redirect-local", { maxRedirects: 3 });
    assert.equal(followed.status, 200);
    assert.equal(followed.redirects.length, 1);
    await assert.rejects(req("/redirect-internal", { maxRedirects: 3 }), (e: RequestError) => e.kind === "blocked");
  });

  it("reports connection failures as network errors", async () => {
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const p = (closed.address() as AddressInfo).port;
    closed.close();
    await assert.rejects(
      httpRequest({ url: `http://127.0.0.1:${p}/`, method: "GET", timeoutMs: 1000, maxResponseBytes: 1e6, maxRedirects: 0, policy: createSsrfPolicy([`127.0.0.1:${p}`]) }),
      (e: RequestError) => e.kind === "network_error" && /refused/i.test(e.message),
    );
  });

  // ---- full check pipeline over the network
  const target = (path: string, over: Partial<CheckTarget> = {}): CheckTarget => ({
    url: base + path, method: "GET", headers: {}, requestBody: null, timeoutMs: 1000, followRedirects: false,
    maxRetries: 0, expectedStatusCodes: null, assertions: [], driftDetection: false, schemaIgnorePaths: [], ...over,
  });

  it("retries transient failures with backoff", async () => {
    const out = await runCheck(target("/flaky", { maxRetries: 2 }), { policy: allow(), maxResponseBytes: 1e6, sleep: async () => {} });
    assert.equal(out.status, "passed");
    assert.equal(out.attempts, 2);
  });

  it("sends auth headers supplied at check time", async () => {
    const out = await runCheck(
      target("/echo-auth", { assertions: assertionListSchema.parse([{ path: "auth", operator: "equals", expected: "Bearer xyz" }]) }),
      { policy: allow(), maxResponseBytes: 1e6, authHeaders: { authorization: "Bearer xyz" } },
    );
    assert.equal(out.status, "passed");
  });
});

describe("check classification (fake transport)", () => {
  const policy = createSsrfPolicy();
  const respond = (status: number, body: string, contentType = "application/json") =>
    async (): Promise<HttpResponse> => ({
      status, headers: { "content-type": contentType }, body: Buffer.from(body), finalUrl: "https://api.test/",
      redirects: [], latencyMs: 50, ttfbMs: 40,
      timings: { dnsMs: 5, connectMs: 5, tlsMs: 10, waitMs: 20, downloadMs: 10, failedDuring: null },
    });
  const target: CheckTarget = {
    url: "https://api.test/", method: "GET", headers: {}, requestBody: null, timeoutMs: 1000, followRedirects: false,
    maxRetries: 0, expectedStatusCodes: null, assertions: [], driftDetection: true, schemaIgnorePaths: [],
  };
  const check = (request: () => Promise<HttpResponse>, over: Partial<CheckTarget> = {}, deps = {}) =>
    runCheck({ ...target, ...over }, { policy, maxResponseBytes: 1e6, request, ...deps });

  it("passes a healthy JSON response and records its schema", async () => {
    const out = await check(respond(200, '{"id":1}'));
    assert.equal(out.status, "passed");
    assert.deepEqual(out.observedSchema?.required, ["id"]);
  });

  it("classifies HTTP errors, honouring expected status codes", async () => {
    assert.equal((await check(respond(500, "{}"))).failureKind, "http_error");
    assert.equal((await check(respond(404, "{}"))).errorMessage, "HTTP 404 (expected 2xx)");
    assert.equal((await check(respond(404, "{}"), { expectedStatusCodes: [404] })).status, "passed");
  });

  it("classifies wrong content type and invalid JSON", async () => {
    assert.equal((await check(respond(200, "<html/>", "text/html"))).failureKind, "unexpected_content_type");
    assert.equal((await check(respond(200, "{bad"))).failureKind, "invalid_json");
  });

  it("classifies transport errors", async () => {
    for (const kind of ["timeout", "network_error", "blocked", "response_too_large"] as const) {
      const out = await check(async () => { throw new RequestError(kind, kind); });
      assert.equal(out.status, "failed");
      assert.equal(out.failureKind, kind);
    }
  });

  it("does not retry non-transient failures", async () => {
    let calls = 0;
    const out = await check(async () => { calls++; throw new RequestError("blocked", "no"); }, { maxRetries: 3 });
    assert.equal(calls, 1);
    assert.equal(out.attempts, 1);
  });

  it("classifies assertion failures", async () => {
    const assertions = assertionListSchema.parse([{ path: "id", operator: "type", expected: "string" }]);
    const out = await check(respond(200, '{"id":1}'), { assertions });
    assert.equal(out.failureKind, "assertion_failed");
    assert.equal(out.errorMessage, "Assertion failed: $.id: expected string, received number");
  });

  it("fails on breaking drift but only records non-breaking drift", async () => {
    const baseline = { types: ["object" as const], required: ["id"], properties: { id: { types: ["number" as const] } } };
    const breaking = await check(respond(200, '{"id":"x"}'), {}, { activeBaseline: baseline });
    assert.equal(breaking.failureKind, "schema_drift");
    const additive = await check(respond(200, '{"id":1,"extra":true}'), {}, { activeBaseline: baseline });
    assert.equal(additive.status, "passed");
    assert.equal(additive.schemaChanges[0]!.kind, "property_added");
  });

  it("marks latency anomalies as degraded, not failed", async () => {
    const latencyBaseline = { sampleCount: 50, median: 10, mad: 1, p95: 12 };
    const slow = async (): Promise<HttpResponse> => ({ ...(await respond(200, "{}")()), latencyMs: 900 });
    const out = await check(slow, {}, { latencyBaseline });
    assert.equal(out.status, "degraded");
    assert.equal(out.failureKind, "latency_anomaly");
  });

  it("accepts empty bodies (e.g. 204, HEAD)", async () => {
    assert.equal((await check(respond(204, "", ""))).status, "passed");
  });
});
