import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createDemoApp } from "../demo-api/app.ts";
import { EXIT_CONTRACT_BROKEN, EXIT_OK, EXIT_USAGE, runCli } from "../src/cli/run.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const V1 = path.join(ROOT, "demo-api", "openapi.yaml");
const V2 = path.join(ROOT, "demo-api", "openapi-v2.yaml");

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l), readFile: (p) => readFileSync(p, "utf8") });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("CLI: diff", () => {
  it("passes when nothing changed", async () => {
    const r = await cli("diff", V1, V1);
    assert.equal(r.code, EXIT_OK);
    assert.match(r.out, /No differences/);
  });

  it("fails the build on a breaking change and names it", async () => {
    const r = await cli("diff", V1, V2);
    assert.equal(r.code, EXIT_CONTRACT_BROKEN);
    assert.match(r.out, /BREAKING/);
    assert.match(r.out, /FAILED/);
  });

  it("--fail-on never reports without failing; json output is machine-readable", async () => {
    const r = await cli("diff", V1, V2, "--fail-on", "never", "--format", "json");
    assert.equal(r.code, EXIT_OK);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.summary.breaking > 0);
    assert.ok(Array.isArray(parsed.operations));
  });

  it("reports usage problems with exit code 2", async () => {
    assert.equal((await cli()).code, EXIT_USAGE);
    assert.equal((await cli("help")).code, EXIT_OK);
    assert.equal((await cli("nonsense")).code, EXIT_USAGE);
    assert.equal((await cli("diff", V1)).code, EXIT_USAGE);
    assert.equal((await cli("diff", V1, V2, "--fail-on", "sometimes")).code, EXIT_USAGE);
    assert.equal((await cli("diff", V1, V2, "--no-such-flag")).code, EXIT_USAGE);
    const missing = await cli("diff", V1, path.join(ROOT, "does-not-exist.yaml"));
    assert.equal(missing.code, EXIT_USAGE);
    assert.match(missing.err, /Cannot read/);
  });
});

describe("CLI: check against a live API", () => {
  let server: Server;
  let base: string;
  const demo = createDemoApp({ slowMs: 50, timeoutMs: 2000 });
  before(async () => {
    await new Promise<void>((resolve) => {
      server = demo.app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    demo.clearTimers();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const check = (...extra: string[]) => cli("check", "--spec", V1, "--operation", "GET /users/{id}", "--url", `${base}/users/42`, ...extra);

  it("passes when the live response matches the spec", async () => {
    demo.setScenario("normal");
    const r = await check();
    assert.equal(r.code, EXIT_OK, r.out + r.err);
    assert.match(r.out, /OK/);
  });

  it("fails when the API breaks the contract", async () => {
    demo.setScenario("wrong_type");
    const r = await check("--format", "json");
    demo.setScenario("normal");
    assert.equal(r.code, EXIT_CONTRACT_BROKEN);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.failureKind, "contract_violation");
    assert.ok(parsed.contractIssues.length > 0);
  });

  it("fails on an unexpected status", async () => {
    demo.setScenario("http_500");
    const r = await check();
    demo.setScenario("normal");
    assert.equal(r.code, EXIT_CONTRACT_BROKEN);
    assert.match(r.out, /http_error/);
  });

  it("rejects bad arguments", async () => {
    assert.equal((await cli("check", "--spec", V1)).code, EXIT_USAGE);
    assert.equal((await check("--header", "no-colon")).code, EXIT_USAGE);
    assert.equal((await check("--timeout", "5")).code, EXIT_USAGE);
    const unknownOp = await cli("check", "--spec", V1, "--operation", "GET /nope", "--url", `${base}/users/42`);
    assert.equal(unknownOp.code, EXIT_USAGE);
    assert.equal((await cli("check", "--spec", V1, "--operation", "GET /users/{id}", "--url", "ftp://x/y")).code, EXIT_USAGE);
  });

  it("works as a real process (exit code is what CI sees)", () => {
    const run = (args: string[]) => {
      try {
        execFileSync(process.execPath, [path.join(ROOT, "src", "cli.ts"), ...args], { stdio: "pipe" });
        return 0;
      } catch (err) {
        return (err as { status: number }).status;
      }
    };
    assert.equal(run(["diff", V1, V1]), 0);
    assert.equal(run(["diff", V1, V2]), 1);
    assert.equal(run(["diff", V1]), 2);
  });
});
