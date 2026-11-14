/** Executable entry point for the CI command-line tool. See src/cli/run.ts. */
import { readFileSync, writeFileSync } from "node:fs";
import { EXIT_USAGE, runCli } from "./cli/run.ts";

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    readFile: (path) => readFileSync(path, "utf8"),
    writeFile: (path, text) => writeFileSync(path, text, "utf8"),
    env: process.env,
  });
} catch (err) {
  console.error(`unexpected error: ${(err as Error).message}`);
  process.exitCode = EXIT_USAGE;
}
