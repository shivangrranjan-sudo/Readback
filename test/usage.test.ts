/**
 * `readback lock scan`: finding the fields the code reads, from the code.
 * Uses real files in a temporary folder, because the TypeScript compiler
 * reads them from disk.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { EXIT_CONTRACT_BROKEN, EXIT_OK, EXIT_USAGE, runCli } from "../src/cli/run.ts";
import { parseLockfile, serializeLockfile, type Lockfile } from "../src/contract/lockfile.ts";
import { inferSchema } from "../src/contract/schemaInference.ts";
import { generateTypes, typeNameOf } from "../src/contract/typegen.ts";
import { scanUsage } from "../src/contract/usage.ts";

const LOCK: Lockfile = {
  lockfileVersion: 1,
  apis: {
    weather: {
      name: "Weather", method: "GET", url: "https://w.test/", samples: 1,
      schema: inferSchema({ current: { temp: 1, wind: 2, gust: 3 }, units: { temp: "C", wind: "km/h" }, place: { city: "Oslo", country: "NO" }, alerts: [{ title: "x", level: 1 }], station: "a" }),
    },
    video: {
      name: "Video", method: "GET", url: "https://v.test/", samples: 1,
      schema: inferSchema({ title: "t", author: { name: "n", url: "u" }, tags: ["a"], "content-rating": "pg" }),
    },
    unused: { name: "Unused", method: "GET", url: "https://u.test/", samples: 1, schema: inferSchema({ a: 1 }) },
  },
};

// Every pattern the scanner must understand, each commented with what it reads.
const CODE = `
import type { Weather, Video } from "./readback-types.ts";

export function show(w: Weather, v: Video, maybe?: Weather) {
  const t = w.current.temp;                         // $.current.temp
  const { wind } = w.current;                       // $.current.wind (destructuring)
  const units = w.units;                            // $.units (used whole below)
  console.log(units);
  const titles = w.alerts.map((a) => a.title);      // $.alerts[*].title
  const first = w.alerts[0]!.level;                 // $.alerts[*].level
  const city = maybe?.place.city;                   // $.place.city (optional chaining)
  const { author: { name } } = v;                   // $.author.name (nested destructuring)
  const n = v.tags.length;                          // $.tags (the array itself is used)
  const r = v["content-rating"];                    // $.content-rating (element access with a string)
  return [t, wind, titles, first, city, name, n, r];
}
`;

describe("lock scan", () => {
  let dir: string;
  let typesFile: string;
  let lockfile: string;
  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "readback-scan-"));
    typesFile = path.join(dir, "readback-types.ts");
    lockfile = path.join(dir, "readback.lock.json");
    writeFileSync(typesFile, generateTypes(LOCK, "readback.lock.json"));
    writeFileSync(lockfile, serializeLockfile(LOCK));
    writeFileSync(path.join(dir, "app.ts"), CODE);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("finds the deepest field each expression reads", async () => {
    const typeToKey = new Map(Object.keys(LOCK.apis).map((k) => [typeNameOf(k), k]));
    const r = await scanUsage([path.join(dir, "app.ts")], typesFile, typeToKey);
    assert.deepEqual(r.byKey.get("weather"), [
      "$.alerts[*].level",
      "$.alerts[*].title",
      "$.current.temp",
      "$.current.wind",
      "$.place.city",
      "$.units",
    ]);
    assert.deepEqual(r.byKey.get("video"), ["$.author.name", "$.content-rating", "$.tags"]);
    assert.equal(r.byKey.has("unused"), false);
  });

  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      readFile: (p) => readFileSync(p, "utf8"),
      writeFile: (p, t) => writeFileSync(p, t),
      env: {},
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("--check fails until --write records the fields, then passes", async () => {
    const args = ["lock", "scan", dir, "--lockfile", lockfile, "--types", typesFile];
    const before = await run(...args, "--check");
    assert.equal(before.code, EXIT_CONTRACT_BROKEN, before.out);
    assert.match(before.out, /\+ \$\.current\.temp/);
    assert.match(before.out, /unused\n {2}no reads found/);

    const write = await run(...args, "--write");
    assert.equal(write.code, EXIT_OK, write.err);
    assert.match(write.out, /Updated the consumed fields of 2 APIs/);
    const lock = parseLockfile(readFileSync(lockfile, "utf8"));
    assert.deepEqual(lock.apis.weather!.consumedPaths, ["$.alerts[*].level", "$.alerts[*].title", "$.current.temp", "$.current.wind", "$.place.city", "$.units"]);
    assert.equal(lock.apis.unused!.consumedPaths, undefined, "an API the code never reads is left alone");

    const after = await run(...args, "--check");
    assert.equal(after.code, EXIT_OK, after.out);
    assert.match(after.out, /OK: the lockfile's consumed fields match the code/);

    // The code stops reading a field: --check names it.
    writeFileSync(path.join(dir, "app.ts"), CODE.replace("const { wind } = w.current;", "const wind = 0;"));
    const stale = await run(...args, "--check");
    assert.equal(stale.code, EXIT_CONTRACT_BROKEN);
    assert.match(stale.out, /- \$\.current\.wind {2}\(in the lockfile, no longer read\)/);
    writeFileSync(path.join(dir, "app.ts"), CODE);
  });

  it("rejects bad usage", async () => {
    assert.equal((await run("lock", "scan", "--lockfile", lockfile)).code, EXIT_USAGE, "no files");
    assert.equal((await run("lock", "scan", path.join(dir, "missing"), "--lockfile", lockfile, "--types", typesFile)).code, EXIT_USAGE);
    assert.equal((await run("lock", "scan", dir, "--write", "--check", "--lockfile", lockfile)).code, EXIT_USAGE);
  });
});
