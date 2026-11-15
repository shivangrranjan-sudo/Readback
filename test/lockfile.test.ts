import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createDemoApp } from "../demo-api/app.ts";
import { EXIT_CONTRACT_BROKEN, EXIT_OK, EXIT_USAGE, runCli } from "../src/cli/run.ts";
import {
  literalSecrets,
  parseLockfile,
  placeholderSecretParams,
  resolveEnv,
  serializeLockfile,
  slugify,
  type Lockfile,
} from "../src/contract/lockfile.ts";
import { diffSchemas, inferSchema, mergeSchemas } from "../src/contract/schemaInference.ts";
import { parseUse } from "../src/cli/lock.ts";
import { generateTypes, typeNameOf } from "../src/contract/typegen.ts";
import { startStack } from "./helpers.ts";

const lockOf = (apis: Lockfile["apis"]): Lockfile => ({ lockfileVersion: 1, apis });

describe("lockfile format", () => {
  it("derives keys and type names from human names", () => {
    assert.equal(slugify("GitHub REST API"), "github-rest-api");
    assert.equal(slugify("  Café / Menü v2 "), "cafe-menu-v2");
    assert.equal(slugify("!!!"), "api");
    assert.equal(typeNameOf("github-rest-api"), "GithubRestApi");
    assert.equal(typeNameOf("2fa-codes"), "Api2faCodes");
  });

  it("refuses credentials written in plain text, accepts ${ENV} references", () => {
    assert.equal(literalSecrets({ url: "https://x.test/", headers: { authorization: "Bearer abc" } }).length, 1);
    assert.match(literalSecrets({ url: "https://x.test/", headers: { "x-api-key": "abc" } })[0]!, /"x-api-key: \$\{MY_API_KEY\}"/);
    assert.match(literalSecrets({ url: "https://x.test/", headers: { Authorization: "Bearer abc" } })[0]!, /Bearer \$\{MY_API_TOKEN\}/);
    assert.equal(literalSecrets({ url: "https://x.test/?api_key=abc&q=1" }).length, 1);
    assert.equal(literalSecrets({ url: "https://x.test/?key=abc" }).length, 1);
    assert.deepEqual(literalSecrets({ url: "https://x.test/?key=${K}&q=abc", headers: { authorization: "Bearer ${T}", accept: "x" } }), []);
  });

  it("applies the no-secrets rule to bodies and login steps too", () => {
    const login = (body: string) => ({ url: "https://x.test/", setup: { method: "POST", url: "https://x.test/login", body, extract: [{ from: "body" as const, path: "$.token", toHeader: "authorization" }] } });
    assert.match(literalSecrets(login('{"username":"me","password":"hunter2"}'))[0]!, /login step body field "\$\.password"/);
    assert.match(literalSecrets(login("username=me&client_secret=abc"))[0]!, /client_secret/);
    assert.deepEqual(literalSecrets(login('{"username":"me","password":"${MY_PASSWORD}"}')), []);
    assert.deepEqual(literalSecrets(login("${MY_LOGIN_BODY}")), []);
    assert.deepEqual(literalSecrets({ url: "https://x.test/", body: '{"query":"{ viewer { login } }"}' }), [], "ordinary bodies are fine");
    assert.equal(literalSecrets({ url: "https://x.test/", body: '{"auth":{"api_key":"abc"}}' }).length, 1, "nested keys count");
  });

  it("reads --use rules for login steps", () => {
    assert.deepEqual(parseUse("Authorization: Bearer {body:$.access_token}"), { from: "body", path: "$.access_token", toHeader: "Authorization", prefix: "Bearer " });
    assert.deepEqual(parseUse("x-session: {header:x-session-id}"), { from: "header", name: "x-session-id", toHeader: "x-session" });
    assert.throws(() => parseUse("Authorization Bearer"), /expected/);
    assert.throws(() => parseUse("Authorization: {body:not a path}"), /--use/);
  });

  it("turns credential query parameters into environment references", () => {
    const r = placeholderSecretParams("https://x.test/w?q=oslo&appid=abc123#top", "WEATHER");
    assert.equal(r.url, "https://x.test/w?q=oslo&appid=${WEATHER_APPID}#top");
    assert.deepEqual(r.vars, ["WEATHER_APPID"]);
    assert.equal(placeholderSecretParams("https://x.test/w?q=1", "W").url, "https://x.test/w?q=1");
  });

  it("resolves references and names a missing variable", () => {
    assert.equal(resolveEnv("Bearer ${T}", { T: "s3cret" }), "Bearer s3cret");
    assert.throws(() => resolveEnv("Bearer ${T}", {}), /T is not set/);
  });

  it("serialises deterministically and round-trips", () => {
    const schema = inferSchema({ b: 1, a: { d: [1], c: null }, list: ["x"] });
    const a = serializeLockfile(lockOf({ zeta: { name: "Z", method: "GET", url: "https://z.test/", samples: 1, schema }, alpha: { name: "A", method: "GET", url: "https://a.test/", samples: 2, schema } }));
    const b = serializeLockfile(lockOf({ alpha: { name: "A", method: "GET", url: "https://a.test/", samples: 2, schema }, zeta: { name: "Z", method: "GET", url: "https://z.test/", samples: 1, schema } }));
    assert.equal(a, b);
    assert.ok(a.indexOf('"alpha"') < a.indexOf('"zeta"'));
    assert.equal(serializeLockfile(parseLockfile(a)), a);
    assert.match(a, /\{ "types": \["number"\] \}/, "leaf schemas stay on one line");
  });

  it("rejects invalid files with a useful message", () => {
    assert.throws(() => parseLockfile("{"), /not valid JSON/);
    assert.throws(() => parseLockfile('{"lockfileVersion": 9, "apis": {}}'), /lockfileVersion 9/);
    const badKey = { lockfileVersion: 1, apis: { "Bad Key": { name: "X", method: "GET", url: "https://x.test/", samples: 1, schema: { types: ["object"] } } } };
    assert.throws(() => parseLockfile(JSON.stringify(badKey)), /lowercase/);
    assert.throws(() => parseLockfile('{"lockfileVersion": 1, "apis": {"x": {}}}'), /apis\.x\.name/);
    const leaky = lockOf({ x: { name: "X", method: "GET", url: "https://x.test/", headers: { authorization: "Bearer abc" }, samples: 1, schema: { types: ["object"] } } });
    assert.throws(() => parseLockfile(JSON.stringify(leaky)), /credential/);
  });
});

describe("type generation", () => {
  it("maps observed shapes to TypeScript", () => {
    // Three responses: `nick` only sometimes present, `email` sometimes null, tags empty once.
    const schema = [
      { id: 1, email: "a@x", tags: [], meta: {}, "content-type": "x", mixed: [1] },
      { id: 2, email: null, nick: "b", tags: ["t"], meta: {}, "content-type": "x", mixed: ["s"] },
    ].map((v) => inferSchema(v)).reduce((a, b) => mergeSchemas(a, b));
    const ts = generateTypes(lockOf({ users: { name: "Users */ evil", method: "GET", url: "https://x.test/u", samples: 2, schema } }), "readback.lock.json");
    assert.match(ts, /export interface Users \{/);
    assert.match(ts, /\n  id: number;/);
    assert.match(ts, /\n  email: string \| null;/);
    assert.match(ts, /\n  nick\?: string;/);
    assert.match(ts, /\n  tags: string\[\];/);
    assert.match(ts, /\n  meta: Record<string, unknown>;/);
    assert.match(ts, /\n  "content-type": string;/);
    assert.match(ts, /\n  mixed: \(string \| number\)\[\];/);
    assert.match(ts, /"users": Users;/);
    assert.ok(!ts.includes("evil */"), "names cannot close the doc comment");
  });

  it("a field only ever seen as null is unknown, and its first real value is not a break", () => {
    const base = inferSchema({ login: "octocat", bio: null });
    const ts = generateTypes(lockOf({ user: { name: "U", method: "GET", url: "https://x.test/", samples: 1, schema: base } }), "f");
    assert.ok(ts.includes("\n  bio: unknown; // only ever null so far\n"), ts);
    const changes = diffSchemas(base, inferSchema({ login: "octocat", bio: "Hello" }));
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.severity, "non_breaking");
    assert.match(changes[0]!.message, /only seen as null/);
    // A field with a known type turning null is still breaking.
    assert.equal(diffSchemas(base, inferSchema({ login: null, bio: null }))[0]!.severity, "breaking");
  });

  it("uses a type alias for non-object roots and catches name clashes", () => {
    const list = inferSchema([{ id: 1 }]);
    assert.match(generateTypes(lockOf({ list: { name: "L", method: "GET", url: "https://x.test/", samples: 1, schema: list } }), "f"), /export type List = \{\n  id: number;\n\}\[\];/);
    const s = { types: ["string" as const] };
    assert.throws(() => generateTypes(lockOf({ "user-v2": { name: "1", method: "GET", url: "https://x.test/", samples: 1, schema: s }, "user-v-2": { name: "2", method: "GET", url: "https://x.test/", samples: 1, schema: s } }), "f"), /both generate/);
    assert.match(generateTypes(lockOf({}), "f"), /ReadbackApis = Record<string, never>/);
  });
});

/** The CLI against an in-memory file system. */
function harness(env: Record<string, string> = {}) {
  const files = new Map<string, string>();
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      readFile: (p) => {
        const text = files.get(p);
        if (text === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return text;
      },
      writeFile: (p, t) => void files.set(p, t),
      env,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { files, run, lock: () => parseLockfile(files.get("readback.lock.json")!) };
}

describe("CLI: lock against a live API", () => {
  let server: Server;
  let base: string;
  let host: string;
  const demo = createDemoApp({ slowMs: 50, timeoutMs: 2000 });
  before(async () => {
    await new Promise<void>((resolve) => {
      server = demo.app.listen(0, "127.0.0.1", () => resolve());
    });
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    base = `http://${host}`;
  });
  after(async () => {
    demo.clearTimers();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const scenario = <T>(name: Parameters<typeof demo.setScenario>[0], fn: () => Promise<T>) => {
    demo.setScenario(name);
    return fn().finally(() => demo.setScenario("normal"));
  };

  it("records a shape, then verifies it; breaking changes fail the build", async () => {
    const h = harness();
    const added = await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "2");
    assert.equal(added.code, EXIT_OK, added.out + added.err);
    assert.deepEqual(Object.keys(h.lock().apis), ["demo-user"]);
    assert.equal(h.lock().apis["demo-user"]!.samples, 2);

    const verify = (...extra: string[]) => h.run("lock", "verify", "--allow-host", host, ...extra);
    assert.equal((await verify()).code, EXIT_OK);

    for (const s of ["wrong_type", "renamed_field", "missing_field", "nullable_field", "nested_change"] as const) {
      const r = await scenario(s, () => verify());
      assert.equal(r.code, EXIT_CONTRACT_BROKEN, `${s} should fail: ${r.out}`);
      assert.match(r.out, /BROKEN/);
      assert.match(r.out, /readback lock update demo-user/);
    }

    const down = await scenario("http_500", () => verify("--format", "json"));
    assert.equal(down.code, EXIT_CONTRACT_BROKEN);
    const parsed = JSON.parse(down.out);
    assert.equal(parsed.results[0].status, "error");
    assert.equal(parsed.results[0].failureKind, "http_error");
  });

  it("treats added fields as compatible unless --fail-on any", async () => {
    const h = harness();
    await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "1");
    const r = await scenario("extra_field", () => h.run("lock", "verify", "--allow-host", host));
    assert.equal(r.code, EXIT_OK, r.out);
    assert.match(r.out, /CHANGED/);
    assert.match(r.out, /nickname/);
    const strict = await scenario("extra_field", () => h.run("lock", "verify", "--allow-host", host, "--fail-on", "any"));
    assert.equal(strict.code, EXIT_CONTRACT_BROKEN);
  });

  it("only fails on fields the project reads when --consume is given", async () => {
    const h = harness();
    await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "1", "--consume", "$.id");
    const unrelated = await scenario("missing_field", () => h.run("lock", "verify", "--allow-host", host));
    assert.equal(unrelated.code, EXIT_OK, unrelated.out);
    assert.match(unrelated.out, /not a field this project reads/);
    const relevant = await scenario("wrong_type", () => h.run("lock", "verify", "--allow-host", host));
    assert.equal(relevant.code, EXIT_CONTRACT_BROKEN);
  });

  it("blocks loopback in verify unless allowed (the lockfile is repo content)", async () => {
    const h = harness();
    await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "1");
    const r = await h.run("lock", "verify");
    assert.equal(r.code, EXIT_CONTRACT_BROKEN);
    assert.match(r.out, /ERROR .*blocked/);
  });

  it("update extends the shape, records changes, and keeps the file stable when nothing changed", async () => {
    const h = harness();
    await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "1");
    const before = h.files.get("readback.lock.json");
    const same = await h.run("lock", "update", "--allow-host", host, "--samples", "1");
    assert.match(same.out, /already up to date/);
    assert.equal(h.files.get("readback.lock.json"), before, "no churn when the API is unchanged");

    const upd = await scenario("nullable_field", () => h.run("lock", "update", "demo-user", "--allow-host", host, "--samples", "1"));
    assert.equal(upd.code, EXIT_OK, upd.out);
    assert.match(upd.out, /email/);
    assert.deepEqual(h.lock().apis["demo-user"]!.schema.properties!.email!.types, ["null", "string"]);
    // Both the old and the new form now verify.
    assert.equal((await h.run("lock", "verify", "--allow-host", host)).code, EXIT_OK);
    assert.equal((await scenario("nullable_field", () => h.run("lock", "verify", "--allow-host", host))).code, EXIT_OK);

    const failed = await scenario("http_500", () => h.run("lock", "update", "--allow-host", host, "--samples", "1"));
    assert.equal(failed.code, EXIT_CONTRACT_BROKEN);
    assert.match(failed.out, /left unchanged/);
  });

  it("writes types and detects a stale types file", async () => {
    const h = harness();
    await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "1");
    assert.equal((await h.run("types", "--check")).code, EXIT_CONTRACT_BROKEN, "missing file is stale");
    assert.equal((await h.run("types")).code, EXIT_OK);
    const ts = h.files.get("readback-types.ts")!;
    assert.match(ts, /export interface DemoUser \{/);
    assert.match(ts, /address: \{\n    city: string;/);
    assert.equal((await h.run("types", "--check")).code, EXIT_OK);
    await scenario("extra_field", () => h.run("lock", "update", "--allow-host", host, "--samples", "1"));
    const stale = await h.run("types", "--check");
    assert.equal(stale.code, EXIT_CONTRACT_BROKEN);
    assert.match(stale.out, /out of date/);
  });

  it("keeps credentials out of the file and reads them from the environment", async () => {
    const h = harness({ DEMO_KEY: "s3cret-value" });
    const plain = await h.run("lock", "add", "Demo", `${base}/users/42`, "--header", "x-api-key: s3cret-value");
    assert.equal(plain.code, EXIT_USAGE);
    assert.match(plain.err, /credential/);
    assert.equal(h.files.size, 0);

    const ok = await h.run("lock", "add", "Demo", `${base}/users/42`, "--samples", "1", "--header", "x-api-key: ${DEMO_KEY}");
    assert.equal(ok.code, EXIT_OK, ok.err);
    assert.match(ok.out, /DEMO_KEY/);
    const text = h.files.get("readback.lock.json")!;
    assert.ok(text.includes("${DEMO_KEY}") && !text.includes("s3cret-value"));

    const noEnv = harness();
    noEnv.files.set("readback.lock.json", text);
    const r = await noEnv.run("lock", "verify", "--allow-host", host);
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.err, /Set DEMO_KEY/);
  });

  it("locks an API behind a login, with the password read from the environment", async () => {
    const h = harness({ DEMO_PASSWORD: "demo-password" });
    const args = [
      "lock", "add", "Secure user", `${base}/secure/users/42`, "--samples", "2",
      "--login-url", `${base}/auth/login`,
      "--login-body", '{"username":"demo","password":"${DEMO_PASSWORD}"}',
      "--use", "Authorization: Bearer {body:$.access_token}",
    ];
    const plain = await h.run(...args.map((a) => a.replace("${DEMO_PASSWORD}", "demo-password")));
    assert.equal(plain.code, EXIT_USAGE, "a literal password is refused");
    assert.match(plain.err, /password/);

    const ok = await h.run(...args);
    assert.equal(ok.code, EXIT_OK, ok.err);
    assert.match(ok.out, /DEMO_PASSWORD/);
    const text = h.files.get("readback.lock.json")!;
    assert.ok(text.includes("${DEMO_PASSWORD}") && !text.includes("demo-password"));
    const entry = h.lock().apis["secure-user"]!;
    assert.deepEqual(entry.setup!.extract, [{ from: "body", path: "$.access_token", toHeader: "Authorization", prefix: "Bearer " }]);
    assert.ok(entry.schema.properties?.email, "the protected response was recorded");

    const verified = await h.run("lock", "verify", "--allow-host", host);
    assert.equal(verified.code, EXIT_OK, verified.out + verified.err);

    const wrong = harness({ DEMO_PASSWORD: "wrong" });
    wrong.files.set("readback.lock.json", text);
    const denied = await wrong.run("lock", "verify", "--allow-host", host);
    assert.notEqual(denied.code, EXIT_OK);
    assert.match(denied.out + denied.err, /setup|login/i);
    assert.ok(!(denied.out + denied.err).includes("wrong"), "the password never appears in output");

    assert.equal((await h.run("lock", "add", "X", `${base}/users/42`, "--use", "Authorization: {body:$.t}")).code, EXIT_USAGE, "--use without --login-url");
  });

  it("handles usage errors and remove", async () => {
    const h = harness();
    assert.equal((await h.run("lock")).code, EXIT_USAGE);
    assert.equal((await h.run("lock", "nonsense")).code, EXIT_USAGE);
    assert.equal((await h.run("lock", "verify")).code, EXIT_USAGE, "no lockfile yet");
    assert.equal((await h.run("lock", "add", "Only a name")).code, EXIT_USAGE);
    assert.equal((await h.run("lock", "add", "X", `${base}/users/42`, "--consume", "not a path")).code, EXIT_USAGE);
    await h.run("lock", "add", "Demo user", `${base}/users/42`, "--samples", "1");
    assert.equal((await h.run("lock", "add", "Demo user", `${base}/users/42`)).code, EXIT_USAGE, "duplicate");
    assert.equal((await h.run("lock", "verify", "nope")).code, EXIT_USAGE);
    const html = await scenario("html_response", () => h.run("lock", "add", "Html", `${base}/users/42`, "--samples", "1"));
    assert.equal(html.code, EXIT_CONTRACT_BROKEN);
    assert.match(html.err, /Nothing was written/);
    assert.equal((await h.run("lock", "remove", "demo-user")).code, EXIT_OK);
    assert.deepEqual(Object.keys(h.lock().apis), []);
  });
});

describe("CLI: lock pull from a running Readback", () => {
  it("imports learned shapes, never secrets, and skips what it can't reproduce", async () => {
    const s = await startStack();
    try {
      const learned = await s.call("POST", "/api/monitors", {
        name: "Demo user", url: `${s.demoUrl}/users/42?appid=abc123`, baselineSamples: 2, maxRetries: 0,
        auth: { type: "bearer", token: "server-side-secret" }, consumedPaths: ["$.id"],
      });
      assert.equal(learned.status, 201, JSON.stringify(learned.body));
      const id = learned.body.monitor.id;
      for (let i = 0; i < 2; i++) assert.equal((await s.call("POST", `/api/monitors/${id}/check`)).status, 201);
      await s.call("POST", "/api/monitors", { name: "Still learning", url: `${s.demoUrl}/users/42`, baselineSamples: 5 });
      const secure = await s.call("POST", "/api/monitors", {
        name: "Secure user", url: `${s.demoUrl}/secure/users/42`, baselineSamples: 1, maxRetries: 0,
        setupStep: {
          url: `${s.demoUrl}/auth/login`, method: "POST", body: { username: "demo", password: "demo-password" },
          extract: [{ from: "body", path: "$.access_token", toHeader: "authorization", prefix: "Bearer " }],
        },
      });
      assert.equal(secure.status, 201, JSON.stringify(secure.body));
      assert.equal((await s.call("POST", `/api/monitors/${secure.body.monitor.id}/check`)).status, 201);

      const contracts = await s.call("GET", "/api/contracts");
      assert.equal(contracts.status, 200);
      assert.ok(!JSON.stringify(contracts.body).includes("server-side-secret"));
      assert.ok(!JSON.stringify(contracts.body).includes("demo-password"), "login bodies stay on the server");

      const h = harness({ READBACK_API_TOKEN: "test-token-0123456789abcdef" });
      const r = await h.run("lock", "pull", "--server", s.apiUrl);
      assert.equal(r.code, EXIT_OK, r.out + r.err);
      assert.match(r.out, /pulled +Demo user as demo-user/);
      assert.match(r.out, /skipped +Still learning: no response shape learned yet/);
      assert.match(r.out, /DEMO_USER_APPID, DEMO_USER_TOKEN/);
      const entry = h.lock().apis["demo-user"]!;
      assert.equal(entry.headers!.authorization, "Bearer ${DEMO_USER_TOKEN}");
      assert.match(entry.url, /appid=\$\{DEMO_USER_APPID\}/);
      assert.deepEqual(entry.consumedPaths, ["$.id"]);
      assert.equal(entry.samples, 2);
      const login = h.lock().apis["secure-user"]!.setup!;
      assert.equal(login.body, "${SECURE_USER_LOGIN_BODY}");
      assert.equal(login.extract[0]!.toHeader, "authorization");
      assert.match(r.out, /SECURE_USER_LOGIN_BODY/);
      const text = h.files.get("readback.lock.json")!;
      assert.ok(!text.includes("server-side-secret") && !text.includes("abc123") && !text.includes("demo-password"));

      const bad = harness({ READBACK_API_TOKEN: "wrong" });
      const denied = await bad.run("lock", "pull", "--server", s.apiUrl);
      assert.equal(denied.code, EXIT_USAGE);
      assert.match(denied.err, /rejected the token/);
      assert.equal((await harness().run("lock", "pull", "--server", s.apiUrl)).code, EXIT_USAGE, "no token");
    } finally {
      await s.stop();
    }
  });
});
