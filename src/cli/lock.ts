/**
 * `readback lock ...` and `readback types`: the contract lockfile.
 *
 *   lock add <name> <url>   call an API a few times, record its response shape
 *   lock pull --server <url> import shapes a running Readback has already learned
 *   lock verify             call every locked API; fail on a breaking change (CI)
 *   lock update [key...]    re-observe and record the API's current shape
 *   lock remove <key...>    stop tracking an API
 *   lock scan <files...>    find the fields the code reads (usage.ts)
 *   types                   generate TypeScript types from the lockfile
 *
 * verify judges with the same engine as the monitor: diffSchemas against the
 * locked shape, consumer paths downgrading changes the project doesn't read.
 *
 * Destinations: `lock add` may call the host typed on the command line
 * (like `readback check`), but verify and update read URLs from a committed
 * file, so private and loopback addresses stay blocked unless explicitly
 * allowed with --allow-host. A pull request that edits the lockfile cannot
 * point CI's secrets at an internal address such as a cloud metadata service.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  canonicalSchema,
  DEFAULT_LOCKFILE,
  emptyLockfile,
  envPrefixOf,
  envVarsOf,
  KEY_PATTERN,
  literalSecrets,
  LockfileError,
  parseLockfile,
  placeholderSecretParams,
  resolveEnv,
  serializeLockfile,
  slugify,
  type LockEntry,
  type LockExtraction,
  type Lockfile,
} from "../contract/lockfile.ts";
import { parsePath } from "../contract/path.ts";
import { diffSchemas, mergeSchemas, type SchemaChange, type SchemaNode } from "../contract/schemaInference.ts";
import { DEFAULT_TYPES_FILE, generateTypes, typeNameOf } from "../contract/typegen.ts";
import { scanUsage, UsageScanError } from "../contract/usage.ts";
import { daysUntilSunset, describeDeprecation, type DeprecationNotice } from "../contract/deprecation.ts";
import type { MonitorContract } from "../drift/contracts.ts";
import { runCheck, type CheckOutcome } from "../monitoring/checkRunner.ts";
import type { SetupStepRuntime } from "../monitoring/setupStep.ts";
import { createSsrfPolicy, validateMonitorUrl } from "../security/ssrf.ts";
import {
  EXIT_CONTRACT_BROKEN,
  EXIT_OK,
  oneOf,
  parseHeaders,
  parseStatusList,
  parseTimeout,
  UsageError,
  withBodyContentType,
  type CliIo,
} from "./common.ts";

export const LOCK_USAGE = `Contract lockfile (default file: ${DEFAULT_LOCKFILE}):
  readback lock add <name> <url> [options]     record an API's response shape
      --method <METHOD>          HTTP method (default: GET)
      --header "Name: value"     repeatable; credentials must be \${ENV_VAR} references
      --body <string>            request body
      --expect-status <codes>    accepted status codes (default: any 2xx)
      --consume <path>           a field your code reads, e.g. $.items[*].id; repeatable
      --ignore <path>            a subtree whose changes don't matter; repeatable
      --samples <n>              responses to learn from (default: 3)
      --key <key>                lockfile key (default: derived from the name)
      --login-url <url>          for APIs behind a login: call this first (POST by default)
      --login-method <METHOD>    method for the login request
      --login-header "Name: v"   repeatable
      --login-body <string>      e.g. '{"user":"me","password":"\${MY_PASSWORD}"}'
      --use "Header: prefix{body:$.path}"  put a value from the login response into a header,
                                 e.g. --use "Authorization: Bearer {body:$.token}"; repeatable
  readback lock pull --server <url> [key...]   import shapes learned by a running Readback
      --token-env <NAME>         variable holding the server's API token (default: READBACK_API_TOKEN)
  readback lock verify [key...]                call each API; fail on breaking changes
      --fail-on <breaking|any>   any = also fail on non-breaking changes (default: breaking)
      --fail-on-sunset <days>    also fail when an API announces it stops working within this many days
      --format <text|json>       output format (default: text)
  readback lock update [key...]                record each API's current shape
      --samples <n>              responses to learn from (default: 3)
      --fresh                    forget the old shape instead of extending it
  readback lock remove <key...>                stop tracking APIs
  readback lock scan <file|folder...>          find the fields your code reads (via the generated types)
      --types <file>             the generated types file (default: ${DEFAULT_TYPES_FILE})
      --write                    store them as each API's consumed fields
      --check                    fail when the lockfile's consumed fields don't match the code (CI)
  Common: --lockfile <file>, --timeout <ms>, --allow-host <host:port> (repeatable; needed
  for private or loopback addresses in verify/update).
  In PowerShell, quote \${VAR} references with single quotes so the shell leaves them alone.`;

export const TYPES_USAGE = `Types:
  readback types [--lockfile <file>] [--out <file>]   write TypeScript types (default: ${DEFAULT_TYPES_FILE})
  readback types --check                              fail when the types file is out of date`;

const MAX_SAMPLES = 20;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

// ---- files ------------------------------------------------------------------

const isMissingFile = (err: unknown) => (err as { code?: string }).code === "ENOENT";

function readLockfile(io: CliIo, file: string, { allowMissing = false } = {}): Lockfile {
  let text: string;
  try {
    text = io.readFile(file);
  } catch (err) {
    if (isMissingFile(err)) {
      if (allowMissing) return emptyLockfile();
      throw new UsageError(`${file} not found. Create it with "readback lock add <name> <url>" or "readback lock pull --server <url>".`);
    }
    throw new UsageError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return parseLockfile(text, file);
  } catch (err) {
    if (err instanceof LockfileError) throw new UsageError(err.message);
    throw err;
  }
}

function writeFile(io: CliIo, file: string, text: string): void {
  if (!io.writeFile) throw new Error("this environment cannot write files");
  try {
    io.writeFile(file, text);
  } catch (err) {
    throw new UsageError(`Cannot write ${file}: ${(err as Error).message}`);
  }
}

/** Positional keys must exist; no keys means every entry. */
function selectKeys(lock: Lockfile, wanted: string[], file: string): string[] {
  const all = Object.keys(lock.apis).sort();
  if (wanted.length === 0) return all;
  const unknown = wanted.filter((k) => !lock.apis[k]);
  if (unknown.length > 0) throw new UsageError(`Not in ${file}: ${unknown.join(", ")} (known: ${all.join(", ") || "none"})`);
  return [...new Set(wanted)];
}

function validPaths(flag: string, paths: string[]): string[] {
  for (const p of paths) {
    try {
      parsePath(p);
    } catch (err) {
      throw new UsageError(`${flag} "${p}": ${(err as Error).message}`);
    }
  }
  return paths;
}

function parseSamples(raw: string | undefined): number {
  const n = Number(raw ?? "3");
  if (!Number.isInteger(n) || n < 1 || n > MAX_SAMPLES) throw new UsageError(`--samples must be 1-${MAX_SAMPLES}`);
  return n;
}

// ---- calling a locked API -------------------------------------------------

interface CallOptions {
  timeoutMs: number;
  allowHosts: string[];
  /** Also allow the entry's own host (only for a URL typed on the command line). */
  trustEntryHost?: boolean;
}

const hostPort = (u: URL) => `${u.hostname.replace(/^\[|\]$/g, "")}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;

/** Substitute ${ENV} references and decide which destinations may be called. */
function prepare(entry: LockEntry, io: CliIo, opts: CallOptions) {
  const env = io.env ?? {};
  const resolveHeaders = (h: Record<string, string> | undefined) => Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k, resolveEnv(v, env)]));
  let url: URL;
  let headers: Record<string, string>;
  let body: string | null;
  let setup: SetupStepRuntime | null = null;
  const trusted: URL[] = [];
  try {
    url = validateMonitorUrl(resolveEnv(entry.url, env));
    headers = resolveHeaders(entry.headers);
    body = entry.body === undefined ? null : resolveEnv(entry.body, env);
    trusted.push(url);
    if (entry.setup) {
      const s = entry.setup;
      const setupUrl = validateMonitorUrl(resolveEnv(s.url, env));
      const setupBody = s.body === undefined ? null : resolveEnv(s.body, env);
      trusted.push(setupUrl);
      setup = {
        url: setupUrl.toString(),
        method: s.method,
        headers: withBodyContentType(resolveHeaders(s.headers), setupBody),
        body: setupBody,
        authHeaders: {},
        extract: s.extract.map((e) => ({ ...e, prefix: e.prefix ?? "" })) as SetupStepRuntime["extract"],
      };
    }
  } catch (err) {
    throw new UsageError(`${entry.name}: ${(err as Error).message}`);
  }
  const allowed = [...opts.allowHosts];
  if (opts.trustEntryHost) allowed.push(...trusted.map(hostPort));
  return { url: url.toString(), headers: withBodyContentType(headers, body), body, setup, policy: createSsrfPolicy(allowed) };
}

/** `--use "Authorization: Bearer {body:$.token}"` -> an extraction rule. */
export function parseUse(raw: string): LockExtraction {
  const m = /^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s?(.*)\{(body|header):([^{}]+)\}\s*$/.exec(raw);
  if (!m) throw new UsageError(`--use "${raw}": expected "Header: prefix{body:$.path}" or "Header: prefix{header:Name}", e.g. "Authorization: Bearer {body:$.token}"`);
  const [, toHeader, prefix, from, what] = m as unknown as [string, string, string, "body" | "header", string];
  const base = { toHeader, ...(prefix ? { prefix } : {}) };
  if (from === "header") return { from, name: what.trim(), ...base };
  const path = what.trim();
  try {
    parsePath(path);
  } catch (err) {
    throw new UsageError(`--use "${raw}": ${(err as Error).message}`);
  }
  return { from, path, ...base };
}

async function callEntry(entry: LockEntry, io: CliIo, opts: CallOptions, baseline: SchemaNode | null): Promise<CheckOutcome> {
  const p = prepare(entry, io, opts);
  return runCheck(
    {
      url: p.url,
      method: entry.method,
      headers: p.headers,
      requestBody: p.body,
      timeoutMs: opts.timeoutMs,
      followRedirects: false,
      maxRetries: 1,
      expectedStatusCodes: entry.expectStatus ?? null,
      assertions: [],
      driftDetection: baseline !== null,
      schemaIgnorePaths: entry.ignorePaths ?? [],
      consumedPaths: entry.consumedPaths ?? [],
    },
    { policy: p.policy, maxResponseBytes: MAX_RESPONSE_BYTES, activeBaseline: baseline, request: io.request, setupStep: p.setup },
  );
}

/** Learn a shape from n fresh responses; any unusable response aborts. */
async function observe(entry: LockEntry, n: number, io: CliIo, opts: CallOptions): Promise<SchemaNode> {
  let schema: SchemaNode | null = null;
  for (let i = 0; i < n; i++) {
    const o = await callEntry(entry, io, opts, null);
    if (o.status === "failed") throw new SampleError(`response ${i + 1} of ${n} failed (${o.failureKind}): ${o.errorMessage}`);
    if (!o.observedSchema) throw new SampleError(`response ${i + 1} of ${n} had no JSON body, so there is no shape to lock`);
    schema = schema ? mergeSchemas(schema, o.observedSchema) : o.observedSchema;
  }
  return schema!;
}

class SampleError extends Error {}

const sameSchema = (a: SchemaNode, b: SchemaNode) => JSON.stringify(canonicalSchema(a)) === JSON.stringify(canonicalSchema(b));

const describeChange = (c: SchemaChange) => c.message + (c.outsideConsumerContract ? " (not a field this project reads)" : "");

// ---- subcommands ------------------------------------------------------------

const lockfileOption = () => ({ type: "string" as const, default: DEFAULT_LOCKFILE });
const commonOptions = () => ({
  lockfile: lockfileOption(),
  timeout: { type: "string" as const, default: "10000" },
  "allow-host": { type: "string" as const, multiple: true as const, default: [] as string[] },
});

async function addCommand(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...commonOptions(),
      method: { type: "string", default: "GET" },
      header: { type: "string", multiple: true, default: [] },
      body: { type: "string" },
      "expect-status": { type: "string" },
      consume: { type: "string", multiple: true, default: [] },
      ignore: { type: "string", multiple: true, default: [] },
      samples: { type: "string", default: "3" },
      key: { type: "string" },
      "login-url": { type: "string" },
      "login-method": { type: "string", default: "POST" },
      "login-header": { type: "string", multiple: true, default: [] },
      "login-body": { type: "string" },
      use: { type: "string", multiple: true, default: [] },
    },
  });
  if (positionals.length !== 2) throw new UsageError('lock add needs a name and a URL: readback lock add "GitHub API" https://api.github.com/');
  const uses = (values.use as string[]).map(parseUse);
  const loginUrl = values["login-url"];
  if (loginUrl && uses.length === 0) throw new UsageError('--login-url needs at least one --use, e.g. --use "Authorization: Bearer {body:$.token}"');
  if (!loginUrl && uses.length > 0) throw new UsageError("--use needs --login-url (the request whose response it reads)");
  if (loginUrl && !/^https?:\/\//i.test(loginUrl)) throw new UsageError("--login-url must start with http:// or https://");
  const loginMethod = values["login-method"]!.toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH"].includes(loginMethod)) throw new UsageError(`Unsupported --login-method ${loginMethod}`);
  const [name, url] = positionals as [string, string];
  const file = values.lockfile!;
  const lock = readLockfile(io, file, { allowMissing: true });
  const key = values.key ?? slugify(name);
  if (!KEY_PATTERN.test(key)) throw new UsageError("--key must be lowercase words joined by hyphens, like github-users");
  if (lock.apis[key]) throw new UsageError(`"${key}" is already in ${file}. Use "readback lock update ${key}" to re-record it.`);

  const method = values.method!.toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(method)) throw new UsageError(`Unsupported method ${method}`);
  const entry: LockEntry = {
    name,
    method,
    url,
    headers: parseHeaders(values.header as string[]),
    ...(values.body !== undefined ? { body: values.body } : {}),
    ...(values["expect-status"] ? { expectStatus: parseStatusList(values["expect-status"])! } : {}),
    consumedPaths: validPaths("--consume", values.consume as string[]),
    ignorePaths: validPaths("--ignore", values.ignore as string[]),
    ...(loginUrl
      ? {
          setup: {
            method: loginMethod,
            url: loginUrl,
            headers: parseHeaders(values["login-header"] as string[]),
            ...(values["login-body"] !== undefined ? { body: values["login-body"] } : {}),
            extract: uses,
          },
        }
      : {}),
    samples: parseSamples(values.samples),
    schema: { types: [] },
  };
  if (!/^https?:\/\//i.test(url)) throw new UsageError("the URL must start with http:// or https://");
  const secrets = literalSecrets(entry);
  if (secrets.length > 0) throw new UsageError(`${secrets[0]}. The lockfile is committed, so it must not contain credentials.`);

  const opts = { timeoutMs: parseTimeout(values.timeout), allowHosts: values["allow-host"] as string[], trustEntryHost: true };
  try {
    entry.schema = await observe(entry, entry.samples, io, opts);
  } catch (err) {
    if (err instanceof SampleError) {
      io.err(`Nothing was written: ${name}: ${err.message}`);
      return EXIT_CONTRACT_BROKEN;
    }
    throw err;
  }
  lock.apis[key] = entry;
  writeFile(io, file, serializeLockfile(lock));
  io.out(`Locked "${name}" as ${key} (learned from ${entry.samples} response${entry.samples === 1 ? "" : "s"}) in ${file}.`);
  const vars = envVarsOf(entry);
  if (vars.length > 0) io.out(`It reads ${vars.join(", ")} from the environment; set ${vars.length === 1 ? "it" : "them"} in CI too.`);
  return EXIT_OK;
}

async function pullCommand(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { lockfile: lockfileOption(), server: { type: "string" }, "token-env": { type: "string", default: "READBACK_API_TOKEN" } },
  });
  if (!values.server) throw new UsageError("lock pull needs --server <url>, e.g. --server http://127.0.0.1:3080");
  let server: URL;
  try {
    server = new URL(values.server);
    if (server.protocol !== "http:" && server.protocol !== "https:") throw new Error("must be http or https");
  } catch (err) {
    throw new UsageError(`--server: ${(err as Error).message}`);
  }
  const tokenVar = values["token-env"]!;
  const token = io.env?.[tokenVar];
  if (!token) throw new UsageError(`Set ${tokenVar} to the server's API_TOKEN (or name another variable with --token-env).`);

  const doFetch = io.fetch ?? fetch;
  let contracts: MonitorContract[];
  try {
    const res = await doFetch(new URL("api/contracts", server.href.endsWith("/") ? server.href : `${server.href}/`), {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) throw new UsageError(`The server rejected the token in ${tokenVar}.`);
    if (!res.ok) throw new UsageError(`The server answered HTTP ${res.status} for /api/contracts.`);
    contracts = ((await res.json()) as { contracts: MonitorContract[] }).contracts;
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`Could not reach ${server.origin}: ${(err as Error).message}`);
  }

  const file = values.lockfile!;
  const lock = readLockfile(io, file, { allowMissing: true });
  const wanted = new Set(positionals);
  const taken = new Set<string>();
  const pulled: string[] = [];
  const envNeeded = new Set<string>();
  let skipped = 0;

  for (const c of contracts) {
    let key = slugify(c.name);
    if (wanted.size > 0 && !wanted.has(key) && !wanted.has(c.name)) continue;
    if (taken.has(key)) key = `${key}-${c.monitorId}`;
    taken.add(key);
    const skip = (why: string) => {
      skipped++;
      io.out(`  skipped  ${c.name}: ${why}`);
    };
    if (c.hasSetupStep && !c.setupStep) {
      skip("it logs in first, and this server is too old to describe the login step");
      continue;
    }
    if (!c.baseline || !c.baseline.schema) {
      skip(c.driftDetection ? "no response shape learned yet" : "schema drift detection is off for this monitor");
      continue;
    }
    if (c.baseline.status !== "active") {
      skip(`still learning its shape (${c.baseline.sampleCount} response(s) so far)`);
      continue;
    }

    // Credentials become ${ENV} references the user fills in.
    const prefix = envPrefixOf(key);
    const headers = { ...c.headers };
    if (c.auth?.type === "bearer") headers.authorization = `Bearer \${${prefix}_TOKEN}`;
    else if (c.auth?.type === "basic") headers.authorization = `Basic \${${prefix}_BASIC_AUTH}`;
    else if (c.auth?.type === "header" && c.auth.headerName) {
      headers[c.auth.headerName.toLowerCase()] = `\${${prefix}_${c.auth.headerName.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}}`;
    }
    const { url } = placeholderSecretParams(c.url, prefix);
    // The login request's secrets (its body and credentials) stay on the server;
    // the lockfile gets references the user fills in from their own secret store.
    let setup: LockEntry["setup"];
    if (c.setupStep) {
      const s = c.setupStep;
      const setupHeaders = { ...s.headers };
      for (const h of s.authHeaderNames) setupHeaders[h] = `\${${prefix}_LOGIN_${h.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}}`;
      setup = {
        method: s.method,
        url: placeholderSecretParams(s.url, `${prefix}_LOGIN`).url,
        headers: setupHeaders,
        ...(s.hasBody ? { body: `\${${prefix}_LOGIN_BODY}` } : {}),
        extract: s.extract.map((e) => ({ ...e, ...(e.prefix ? { prefix: e.prefix } : { prefix: undefined }) })),
      };
    }
    const entry: LockEntry = {
      name: c.name,
      method: c.method,
      url,
      headers,
      ...(c.requestBody !== null ? { body: c.requestBody } : {}),
      ...(c.expectedStatusCodes?.length ? { expectStatus: c.expectedStatusCodes } : {}),
      ignorePaths: c.schemaIgnorePaths,
      consumedPaths: c.consumedPaths,
      ...(setup ? { setup } : {}),
      samples: c.baseline.sampleCount,
      schema: c.baseline.schema,
    };
    if (literalSecrets(entry).length > 0) {
      skip("it sends a credential Readback can't turn into an environment reference");
      continue;
    }
    for (const v of envVarsOf(entry)) envNeeded.add(v);
    lock.apis[key] = entry;
    pulled.push(key);
    io.out(`  pulled   ${c.name} as ${key} (shape learned from ${c.baseline.sampleCount} responses)`);
  }

  if (wanted.size > 0) {
    const known = new Set(contracts.flatMap((c) => [c.name, slugify(c.name)]));
    for (const w of wanted) if (!known.has(w)) io.out(`  missing  ${w}: no monitor with that name or key`);
  }
  if (pulled.length === 0) {
    io.out(`Nothing pulled${skipped ? ` (${skipped} skipped)` : ""}; ${file} was not changed.`);
    return EXIT_OK;
  }
  writeFile(io, file, serializeLockfile(lock));
  io.out(`Wrote ${pulled.length} API${pulled.length === 1 ? "" : "s"} to ${file}${skipped ? ` (${skipped} skipped)` : ""}.`);
  if (envNeeded.size > 0) io.out(`Set these before "readback lock verify": ${[...envNeeded].sort().join(", ")}`);
  return EXIT_OK;
}

type VerifyStatus = "ok" | "changed" | "broken" | "error";

interface VerifyResult {
  key: string;
  name: string;
  status: VerifyStatus;
  failureKind: CheckOutcome["failureKind"];
  message: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  changes: SchemaChange[];
  contractIssues: CheckOutcome["contractIssues"];
  /** Deprecation/Sunset headers on the response, if any. */
  deprecation: DeprecationNotice | null;
}

async function verifyCommand(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...commonOptions(), "fail-on": { type: "string", default: "breaking" }, format: { type: "string", default: "text" }, "fail-on-sunset": { type: "string" } },
  });
  const failOn = oneOf("--fail-on", values["fail-on"], ["breaking", "any"] as const);
  const sunsetDays = values["fail-on-sunset"] === undefined ? null : Number(values["fail-on-sunset"]);
  if (sunsetDays !== null && (!Number.isInteger(sunsetDays) || sunsetDays < 0 || sunsetDays > 3650)) throw new UsageError("--fail-on-sunset must be a whole number of days (0-3650)");
  const format = oneOf("--format", values.format, ["text", "json"] as const);
  const file = values.lockfile!;
  const lock = readLockfile(io, file);
  const keys = selectKeys(lock, positionals, file);
  if (keys.length === 0) throw new UsageError(`${file} has no APIs yet. Add one with "readback lock add <name> <url>".`);
  const opts = { timeoutMs: parseTimeout(values.timeout), allowHosts: values["allow-host"] as string[] };

  // Fail fast on missing variables, before calling anything.
  const missing = [...new Set(keys.flatMap((k) => envVarsOf(lock.apis[k]!)))].filter((v) => !io.env?.[v]);
  if (missing.length > 0) throw new UsageError(`Set ${missing.join(", ")} before verifying (the lockfile references ${missing.length === 1 ? "it" : "them"}).`);

  const results: VerifyResult[] = [];
  for (const key of keys) {
    const entry = lock.apis[key]!;
    const o = await callEntry(entry, io, opts, entry.schema);
    const contractBreak = o.failureKind === "schema_drift" || o.failureKind === "contract_violation";
    const status: VerifyStatus =
      o.status === "failed" ? (contractBreak ? "broken" : "error") : o.schemaChanges.length > 0 ? "changed" : "ok";
    results.push({
      key,
      name: entry.name,
      status,
      failureKind: o.failureKind === "latency_anomaly" ? null : o.failureKind,
      message: o.status === "failed" ? o.errorMessage : null,
      httpStatus: o.httpStatus,
      latencyMs: o.latencyMs,
      changes: o.schemaChanges,
      contractIssues: o.contractIssues.filter((i) => i.severity !== "info"),
      deprecation: o.deprecation,
    });
  }
  const sunsetSoon = (r: VerifyResult) => {
    if (sunsetDays === null || !r.deprecation) return false;
    const days = daysUntilSunset(r.deprecation);
    return days !== null && days <= sunsetDays;
  };

  const count = (s: VerifyStatus) => results.filter((r) => r.status === s).length;
  const summary = { ok: count("ok"), changed: count("changed"), broken: count("broken"), error: count("error") };
  const sunsetting = results.filter(sunsetSoon).length;
  const failed = summary.broken + summary.error > 0 || (failOn === "any" && summary.changed > 0) || sunsetting > 0;

  if (format === "json") {
    io.out(JSON.stringify({ ok: !failed, lockfile: file, summary, results }, null, 2));
    return failed ? EXIT_CONTRACT_BROKEN : EXIT_OK;
  }
  for (const r of results) {
    const entry = lock.apis[r.key]!;
    io.out(`${r.key}  ${entry.method} ${entry.url}`);
    if (r.status === "ok") io.out(`  OK       matches the locked shape (HTTP ${r.httpStatus}, ${r.latencyMs} ms)`);
    else if (r.status === "error") io.out(`  ERROR    could not verify (${r.failureKind}): ${r.message}`);
    else {
      io.out(r.status === "broken" ? "  BROKEN   the response no longer matches the locked shape:" : "  CHANGED  compatible changes (nothing your code relies on broke):");
      const lines = [
        ...r.contractIssues.map((i) => i.message),
        ...r.changes.filter((c) => c.severity === "breaking").map(describeChange),
        ...r.changes.filter((c) => c.severity !== "breaking").map((c) => `${describeChange(c)} [compatible]`),
      ];
      for (const line of lines.slice(0, 20)) io.out(`           ${line}`);
      if (lines.length > 20) io.out(`           ...and ${lines.length - 20} more`);
      io.out(`           If this is the API's new normal: readback lock update ${r.key}, then readback types`);
    }
    if (r.deprecation) {
      io.out(`  ${sunsetSoon(r) ? "SUNSET " : "NOTICE "}  ${describeDeprecation(r.deprecation)}${r.deprecation.link ? ` See ${r.deprecation.link}` : ""}`);
    }
  }
  io.out("");
  const announced = results.filter((r) => r.deprecation).length;
  io.out(`${summary.ok} ok, ${summary.changed} changed, ${summary.broken} broken, ${summary.error} could not be verified${announced ? `, ${announced} announced a deprecation` : ""}`);
  if (sunsetting > 0) io.out(`FAILED: ${sunsetting} API${sunsetting === 1 ? "" : "s"} stop${sunsetting === 1 ? "s" : ""} working within ${sunsetDays} days (--fail-on-sunset).`);
  if (summary.broken + summary.error > 0 || (failOn === "any" && summary.changed > 0)) io.out(`FAILED: ${file} no longer describes what these APIs return.`);
  else if (!failed) io.out("OK");
  return failed ? EXIT_CONTRACT_BROKEN : EXIT_OK;
}

async function updateCommand(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...commonOptions(), samples: { type: "string", default: "3" }, fresh: { type: "boolean", default: false } },
  });
  const file = values.lockfile!;
  const lock = readLockfile(io, file);
  const keys = selectKeys(lock, positionals, file);
  const samples = parseSamples(values.samples);
  const opts = { timeoutMs: parseTimeout(values.timeout), allowHosts: values["allow-host"] as string[] };

  let changed = 0;
  let failures = 0;
  for (const key of keys) {
    const entry = lock.apis[key]!;
    let observed: SchemaNode;
    try {
      observed = await observe(entry, samples, io, opts);
    } catch (err) {
      if (!(err instanceof SampleError)) throw err;
      failures++;
      io.out(`  failed     ${key}: ${err.message} (left unchanged)`);
      continue;
    }
    // By default the old shape is extended, so variation seen before (a field
    // that is sometimes null) isn't forgotten because today's samples lacked it.
    const next = values.fresh ? observed : mergeSchemas(entry.schema, observed);
    if (sameSchema(entry.schema, next)) {
      io.out(`  unchanged  ${key}`);
      continue;
    }
    const changes = diffSchemas(entry.schema, next);
    lock.apis[key] = { ...entry, schema: next, samples: values.fresh ? samples : entry.samples + samples };
    changed++;
    io.out(`  updated    ${key}${changes.length ? ":" : ""}`);
    for (const c of changes.slice(0, 20)) io.out(`             ${c.message}`);
    if (changes.length > 20) io.out(`             ...and ${changes.length - 20} more`);
  }
  if (changed > 0) {
    writeFile(io, file, serializeLockfile(lock));
    io.out(`Updated ${changed} API${changed === 1 ? "" : "s"} in ${file}. Run "readback types" to refresh the generated types.`);
  } else {
    io.out(`${file} is already up to date.`);
  }
  return failures > 0 ? EXIT_CONTRACT_BROKEN : EXIT_OK;
}

function removeCommand(args: string[], io: CliIo): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { lockfile: lockfileOption() } });
  if (positionals.length === 0) throw new UsageError("lock remove needs at least one key");
  const file = values.lockfile!;
  const lock = readLockfile(io, file);
  for (const key of selectKeys(lock, positionals, file)) delete lock.apis[key];
  writeFile(io, file, serializeLockfile(lock));
  io.out(`Removed ${positionals.join(", ")} from ${file}.`);
  return EXIT_OK;
}

/** Source files under the given files/folders (TypeScript only; no node_modules, no .d.ts). */
function sourceFiles(inputs: string[], exclude: string): string[] {
  const out: string[] = [];
  const isSource = (f: string) => /\.(ts|tsx|mts|cts)$/.test(f) && !/\.d\.(ts|mts|cts)$/.test(f);
  const walk = (p: string) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      throw new UsageError(`${p}: no such file or folder`);
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(p).sort()) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const child = path.join(p, name);
        if (statSync(child).isDirectory()) walk(child);
        else if (isSource(name)) out.push(child);
      }
    } else out.push(p);
  };
  inputs.forEach(walk);
  const ex = path.resolve(exclude);
  return [...new Set(out.map((f) => path.resolve(f)))].filter((f) => f !== ex);
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

async function scanCommand(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { lockfile: lockfileOption(), types: { type: "string", default: DEFAULT_TYPES_FILE }, write: { type: "boolean", default: false }, check: { type: "boolean", default: false } },
  });
  if (positionals.length === 0) throw new UsageError("lock scan needs the files or folders of your code, e.g. readback lock scan src");
  if (values.write && values.check) throw new UsageError("use either --write or --check, not both");
  const file = values.lockfile!;
  const lock = readLockfile(io, file);
  const typesFile = path.resolve(values.types!);
  const files = sourceFiles(positionals, typesFile);
  if (files.length === 0) throw new UsageError("no TypeScript files found there");
  const typeToKey = new Map(Object.keys(lock.apis).map((k) => [typeNameOf(k), k]));

  let result;
  try {
    result = await scanUsage(files, typesFile, typeToKey);
  } catch (err) {
    if (err instanceof UsageScanError) throw new UsageError(err.message);
    throw err;
  }

  let differs = 0;
  for (const key of Object.keys(lock.apis).sort()) {
    const found = result.byKey.get(key) ?? [];
    const current = [...(lock.apis[key]!.consumedPaths ?? [])].sort();
    io.out(key);
    if (found.length === 0) {
      io.out("  no reads found in the code (consumed fields left as they are)");
      continue;
    }
    for (const p2 of found) io.out(`  reads    ${p2}`);
    if (sameList(found, current)) {
      io.out("  matches the lockfile");
      continue;
    }
    differs++;
    for (const p2 of found.filter((x) => !current.includes(x))) io.out(`  + ${p2}  (read by the code, not in the lockfile)`);
    for (const p2 of current.filter((x) => !found.includes(x))) io.out(`  - ${p2}  (in the lockfile, no longer read)`);
    if (values.write) lock.apis[key]!.consumedPaths = found;
  }
  io.out("");
  io.out(`Scanned ${result.files.length} file${result.files.length === 1 ? "" : "s"}.`);
  if (values.write) {
    if (differs > 0) {
      writeFile(io, file, serializeLockfile(lock));
      io.out(`Updated the consumed fields of ${differs} API${differs === 1 ? "" : "s"} in ${file}.`);
    } else io.out(`${file} already matches the code; not changed.`);
    return EXIT_OK;
  }
  if (differs === 0) {
    io.out("OK: the lockfile's consumed fields match the code.");
    return EXIT_OK;
  }
  io.out(`${differs} API${differs === 1 ? "'s" : "s'"} consumed fields differ from what the code reads. Run "readback lock scan --write ${positionals.join(" ")}" and commit the result.`);
  return values.check ? EXIT_CONTRACT_BROKEN : EXIT_OK;
}

export async function lockCommand(args: string[], io: CliIo): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "add":
      return addCommand(rest, io);
    case "pull":
      return pullCommand(rest, io);
    case "verify":
      return verifyCommand(rest, io);
    case "update":
      return updateCommand(rest, io);
    case "remove":
      return removeCommand(rest, io);
    case "scan":
      return scanCommand(rest, io);
    default:
      throw new UsageError(sub ? `Unknown lock command "${sub}"` : "lock needs a command: add, pull, verify, update, remove or scan");
  }
}

export function typesCommand(args: string[], io: CliIo): number {
  const { values } = parseArgs({
    args,
    options: { lockfile: lockfileOption(), out: { type: "string", default: DEFAULT_TYPES_FILE }, check: { type: "boolean", default: false } },
  });
  const lockfile = values.lockfile!;
  const out = values.out!;
  const lock = readLockfile(io, lockfile);
  let text: string;
  try {
    text = generateTypes(lock, lockfile.split(/[\\/]/).pop()!);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }

  if (values.check) {
    let current: string | null = null;
    try {
      current = io.readFile(out).replace(/\r\n/g, "\n");
    } catch (err) {
      if (!isMissingFile(err)) throw new UsageError(`Cannot read ${out}: ${(err as Error).message}`);
    }
    if (current === text) {
      io.out(`OK: ${out} matches ${lockfile}.`);
      return EXIT_OK;
    }
    io.out(`FAILED: ${out} is ${current === null ? "missing" : "out of date"}. Run "readback types" and commit the result.`);
    return EXIT_CONTRACT_BROKEN;
  }
  writeFile(io, out, text);
  const n = Object.keys(lock.apis).length;
  io.out(`Wrote ${n} type${n === 1 ? "" : "s"} to ${out}.`);
  return EXIT_OK;
}
