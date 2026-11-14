/**
 * Command-line contract checks for CI pipelines. No server or database is
 * needed: these reuse the same engine the monitor uses, in one process.
 *
 *   readback diff <old-spec> <new-spec>
 *       Compare two OpenAPI documents from the client's point of view and
 *       fail the build when the new one would break existing clients.
 *
 *   readback check --spec <file> --operation "GET /users/{id}" --url <url>
 *       Call a running API once and validate the live response against the
 *       spec (plus optional status expectation).
 *
 *   readback lock add|pull|verify|update|remove   and   readback types
 *       The contract lockfile and the types generated from it (see lock.ts).
 *
 * Exit codes: 0 = contract holds, 1 = contract broken, 2 = usage or I/O error.
 *
 * The logic lives here as a pure function of (argv, io) so it can be tested
 * without spawning processes; src/cli.ts is the thin executable wrapper.
 */
import { parseArgs } from "node:util";
import { getOperationValidator, parseOpenApiDocument, SpecError, type ParsedSpec } from "../contract/openapi.ts";
import { diffSpecs, type DiffSeverity, type SpecDiff } from "../contract/specDiff.ts";
import { runCheck, type CheckOutcome } from "../monitoring/checkRunner.ts";
import { createSsrfPolicy, validateMonitorUrl } from "../security/ssrf.ts";
import {
  EXIT_CONTRACT_BROKEN,
  EXIT_OK,
  EXIT_USAGE,
  parseHeaders,
  parseStatusList,
  parseTimeout,
  UsageError,
  withBodyContentType,
  type CliIo,
} from "./common.ts";
import { lockCommand, LOCK_USAGE, typesCommand, TYPES_USAGE } from "./lock.ts";

export { EXIT_CONTRACT_BROKEN, EXIT_OK, EXIT_USAGE, type CliIo };

const USAGE = `Readback CLI - API contract checks for CI

Usage:
  readback diff <old-spec> <new-spec> [options]
      --fail-on <breaking|warning|never>   what makes the command fail (default: breaking)
      --format <text|json>                 output format (default: text)

  readback check --spec <file> --operation "<METHOD> <path>" --url <url> [options]
      --method <METHOD>          HTTP method to send (default: the operation's method)
      --header "Name: value"     request header; repeatable
      --body <string>            request body (JSON is detected automatically)
      --expect-status <codes>    comma-separated accepted status codes (default: any 2xx)
      --timeout <ms>             request timeout (default: 10000)
      --format <text|json>       output format (default: text)`;

const EXIT_CODES = "Exit codes: 0 contract holds, 1 contract broken, 2 usage or I/O error.";

function loadSpec(io: CliIo, file: string): ParsedSpec {
  let text: string;
  try {
    text = io.readFile(file);
  } catch (err) {
    throw new UsageError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return parseOpenApiDocument(text);
  } catch (err) {
    if (err instanceof SpecError) throw new UsageError(`${file}: ${err.message}`);
    throw err;
  }
}

const MARK: Record<DiffSeverity, string> = { breaking: "BREAKING", warning: "warning ", info: "info    " };

function printDiff(io: CliIo, diff: SpecDiff): void {
  if (diff.operations.length === 0) {
    io.out("No differences that affect clients.");
    return;
  }
  for (const op of diff.operations) {
    io.out(`${op.method} ${op.path} (${op.status})`);
    for (const c of op.changes) io.out(`  ${MARK[c.severity]}  ${c.location}: ${c.message}`);
  }
  const s = diff.summary;
  io.out("");
  io.out(`${s.breaking} breaking, ${s.warning} warning(s), ${s.info} informational`);
}

function diffCommand(args: string[], io: CliIo): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "fail-on": { type: "string", default: "breaking" }, format: { type: "string", default: "text" } },
  });
  if (positionals.length !== 2) throw new UsageError("diff needs exactly two files: <old-spec> <new-spec>");
  const failOn = values["fail-on"]!;
  if (!["breaking", "warning", "never"].includes(failOn)) throw new UsageError("--fail-on must be breaking, warning or never");
  if (!["text", "json"].includes(values.format!)) throw new UsageError("--format must be text or json");

  const diff = diffSpecs(loadSpec(io, positionals[0]!), loadSpec(io, positionals[1]!));
  const failed =
    failOn === "never" ? false : failOn === "warning" ? diff.summary.breaking + diff.summary.warning > 0 : diff.summary.breaking > 0;

  if (values.format === "json") io.out(JSON.stringify({ ok: !failed, ...diff }, null, 2));
  else {
    printDiff(io, diff);
    io.out(failed ? "FAILED: the new specification would break existing clients." : "OK");
  }
  return failed ? EXIT_CONTRACT_BROKEN : EXIT_OK;
}

function printOutcome(io: CliIo, label: string, o: CheckOutcome): void {
  io.out(`${label}`);
  io.out(`  HTTP ${o.httpStatus ?? "-"}  ${o.latencyMs ?? "-"} ms  ${o.contentType ?? "no content type"}`);
  for (const i of o.contractIssues) io.out(`  ${i.severity === "info" ? "info    " : "VIOLATION"}  ${i.message}`);
  if (o.status === "passed") io.out("OK: the response matches the contract.");
  else io.out(`FAILED (${o.failureKind ?? "unknown"}): ${o.errorMessage ?? "check failed"}`);
}

async function checkCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      spec: { type: "string" },
      operation: { type: "string" },
      url: { type: "string" },
      method: { type: "string" },
      header: { type: "string", multiple: true, default: [] },
      body: { type: "string" },
      "expect-status": { type: "string" },
      timeout: { type: "string", default: "10000" },
      format: { type: "string", default: "text" },
    },
  });
  if (!values.spec || !values.operation || !values.url) throw new UsageError("check needs --spec, --operation and --url");
  if (!["text", "json"].includes(values.format!)) throw new UsageError("--format must be text or json");

  const [opMethod, ...rest] = values.operation.trim().split(/\s+/);
  const opPath = rest.join(" ");
  if (!opMethod || !opPath.startsWith("/")) throw new UsageError('--operation must look like "GET /users/{id}"');

  const timeoutMs = parseTimeout(values.timeout);
  const expectedStatusCodes = parseStatusList(values["expect-status"]);

  const spec = loadSpec(io, values.spec);
  let validator;
  try {
    validator = getOperationValidator(spec, opMethod, opPath);
  } catch (err) {
    if (err instanceof SpecError) throw new UsageError(err.message);
    throw err;
  }

  let url: URL;
  try {
    url = validateMonitorUrl(values.url);
  } catch (err) {
    throw new UsageError(`--url: ${(err as Error).message}`);
  }
  const body = values.body ?? null;
  const headers = withBodyContentType(parseHeaders(values.header as string[]), body);

  // In CI the target is typically a service started by the pipeline itself
  // (localhost, a container name). The person running the command chose the
  // URL, so the server-side SSRF restriction doesn't apply to that one host.
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const policy = createSsrfPolicy([`${url.hostname.replace(/^\[|\]$/g, "")}:${port}`]);

  const outcome = await runCheck(
    {
      url: url.toString(),
      method: (values.method ?? opMethod).toUpperCase(),
      headers,
      requestBody: body,
      timeoutMs,
      followRedirects: false,
      maxRetries: 0,
      expectedStatusCodes,
      assertions: [],
      driftDetection: false,
      schemaIgnorePaths: [],
    },
    { policy, maxResponseBytes: 5 * 1024 * 1024, validator, request: io.request },
  );

  const ok = outcome.status !== "failed";
  if (values.format === "json") {
    io.out(JSON.stringify({
      ok, status: outcome.status, failureKind: outcome.failureKind, message: outcome.errorMessage,
      httpStatus: outcome.httpStatus, latencyMs: outcome.latencyMs, contractIssues: outcome.contractIssues,
    }, null, 2));
  } else {
    printOutcome(io, `${opMethod.toUpperCase()} ${opPath}  ->  ${url.origin}${url.pathname}`, outcome);
  }
  return ok ? EXIT_OK : EXIT_CONTRACT_BROKEN;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "diff") return diffCommand(rest, io);
    if (command === "check") return await checkCommand(rest, io);
    if (command === "lock") return await lockCommand(rest, io);
    if (command === "types") return typesCommand(rest, io);
    if (!command || command === "help" || command === "--help" || command === "-h") {
      io.out(`${USAGE}

${LOCK_USAGE}

${TYPES_USAGE}

${EXIT_CODES}`);
      return command ? EXIT_OK : EXIT_USAGE;
    }
    throw new UsageError(`Unknown command "${command}"`);
  } catch (err) {
    // parseArgs reports bad flags as TypeErrors with an ERR_PARSE_ARGS_* code.
    const code = (err as { code?: string }).code ?? "";
    if (err instanceof UsageError || code.startsWith("ERR_PARSE_ARGS")) {
      io.err(`error: ${(err as Error).message}`);
      io.err('Run "readback help" for usage.');
      return EXIT_USAGE;
    }
    throw err;
  }
}
