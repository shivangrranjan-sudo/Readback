/**
 * Helper commands for the live-testing stack (compose.live.yml).
 *
 *   node scripts/live.ts init                 create .env.live with fresh random secrets (never overwrites)
 *   node scripts/live.ts backup               pg_dump the live database into the backup folder (keeps the newest 14)
 *   node scripts/live.ts restore-test [file]  restore a backup (default: newest) into a scratch database and verify it
 *   node scripts/live.ts restore <file>       replace the live database with a backup (asks for confirmation)
 *
 * No dependencies and no custom cryptography: backups are PostgreSQL's own
 * custom-format dumps, made and restored by pg_dump / pg_restore inside the
 * stack's postgres container, so no PostgreSQL install is needed on Windows.
 *
 * Dumps are NOT encrypted. They contain monitor settings, webhook URLs and
 * (encrypted) API credentials, so they are written to a local, non-synced
 * folder outside the repository, and this script refuses repository and
 * cloud-synced locations.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = join(ROOT, ".env.live");
const COMPOSE = ["compose", "-f", join(ROOT, "compose.live.yml"), "--env-file", ENV_FILE];
const USER = "readback";
const DB = "readback";
const SCRATCH_DB = "readback_restore";
const PREVIOUS_DB = "readback_previous";
const KEEP = 14;
const PREFIX = "readback-live-";
/** Path segments of common sync clients (OneDrive, "OneDrive - Org", Dropbox, Google Drive, iCloud Drive). */
const SYNCED_FOLDER = /(^|[\\/])(onedrive[^\\/]*|dropbox|google drive|my drive|icloud ?drive)([\\/]|$)/i;

class UserError extends Error {}

// ---------------------------------------------------------------- helpers

/** Runs `docker compose … <args>` for the live stack. */
function compose(
  args: string[],
  opts: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream; quiet?: boolean } = {},
): Promise<string> {
  return new Promise((ok, fail) => {
    const child = spawn("docker", [...COMPOSE, ...args], {
      cwd: ROOT,
      stdio: [opts.stdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    if (opts.stdin) opts.stdin.pipe(child.stdin!);
    if (opts.stdout) child.stdout!.pipe(opts.stdout);
    else child.stdout!.on("data", (d) => (out += d));
    child.stderr!.on("data", (d) => (err += d));
    child.on("error", (e) => fail(new UserError(`could not run docker (is Docker Desktop running?): ${e.message}`)));
    child.on("close", (code) => {
      if (code === 0) return ok(out);
      fail(new Error(`docker compose ${args.slice(0, 3).join(" ")} … failed (exit ${code})\n${err.trim()}`));
    });
  });
}

/** Runs SQL statements one by one (each its own -c, so DROP/ALTER DATABASE work). */
function psql(db: string, ...statements: string[]): Promise<string> {
  const cs = statements.flatMap((s) => ["-c", s]);
  return compose(["exec", "-T", "postgres", "psql", "-U", USER, "-d", db, "-v", "ON_ERROR_STOP=1", "-AtX", ...cs]);
}

async function ensureRunning(): Promise<void> {
  if (!existsSync(ENV_FILE)) throw new UserError(".env.live not found. Run `npm run live:init` first.");
  const running = await compose(["ps", "--status", "running", "--services"]);
  if (!running.split(/\r?\n/).includes("postgres")) {
    throw new UserError("The live stack's database is not running. Start it with `npm run live:up`.");
  }
}

function backupDir(): string {
  const dir = process.env.READBACK_BACKUP_DIR
    ? resolve(process.env.READBACK_BACKUP_DIR)
    : process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Readback", "backups")
      : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "readback", "backups");
  const rel = relative(ROOT, dir);
  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    throw new UserError(`Refusing to write backups inside the repository (${dir}).`);
  }
  if (SYNCED_FOLDER.test(dir)) {
    throw new UserError(
      `Refusing to write unencrypted backups to what looks like a cloud-synced folder (${dir}). ` +
        "Choose a local folder with READBACK_BACKUP_DIR.",
    );
  }
  return dir;
}

function listBackups(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith(PREFIX) && f.endsWith(".dump"))
    .sort()
    .reverse()
    .map((f) => join(dir, f));
}

/** Custom-format dumps start with "PGDMP"; catches empty or truncated files early. */
function assertDumpFile(file: string): void {
  if (!existsSync(file)) throw new UserError(`Backup file not found: ${file}`);
  const fd = openSync(file, "r");
  const head = Buffer.alloc(5);
  readSync(fd, head, 0, 5, 0);
  closeSync(fd);
  if (head.toString("latin1") !== "PGDMP") throw new UserError(`Not a PostgreSQL custom-format dump: ${file}`);
}

function size(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Copies a local file into the postgres container (via stdin, so Windows paths are never an issue). */
async function copyIntoContainer(file: string, dest: string): Promise<void> {
  await compose(["exec", "-T", "postgres", "sh", "-c", `cat > ${dest}`], { stdin: createReadStream(file) });
}

const TABLES_SQL = "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1";

async function rowCounts(db: string, tables: string[]): Promise<Map<string, number>> {
  if (tables.length === 0) return new Map();
  const sql = tables.map((t) => `SELECT '${t}', count(*) FROM public."${t}"`).join(" UNION ALL ");
  const out = await psql(db, sql);
  return new Map(out.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const [t, n] = line.split("|");
    return [t!, Number(n)];
  }));
}

/** Restores `file` into a fresh scratch database and checks it against the live schema. */
async function restoreIntoScratch(file: string): Promise<void> {
  await copyIntoContainer(file, "/tmp/restore.dump");
  try {
    await psql("postgres", `DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`, `CREATE DATABASE ${SCRATCH_DB}`);
    await compose([
      "exec", "-T", "postgres", "pg_restore", "-U", USER, "-d", SCRATCH_DB,
      "--no-owner", "--exit-on-error", "/tmp/restore.dump",
    ]);
  } finally {
    await compose(["exec", "-T", "postgres", "rm", "-f", "/tmp/restore.dump"]).catch(() => {});
  }

  const restoredTables = (await psql(SCRATCH_DB, TABLES_SQL)).trim().split(/\r?\n/).filter(Boolean);
  const liveTables = (await psql(DB, TABLES_SQL)).trim().split(/\r?\n/).filter(Boolean);
  if (!restoredTables.includes("schema_migrations") || !restoredTables.includes("monitors")) {
    throw new Error("The restored database is missing core tables (schema_migrations, monitors).");
  }
  const migrations = async (db: string) => (await psql(db, "SELECT version FROM schema_migrations ORDER BY 1")).trim();
  const [restoredMig, liveMig] = await Promise.all([migrations(SCRATCH_DB), migrations(DB)]);

  const restored = await rowCounts(SCRATCH_DB, restoredTables);
  const live = await rowCounts(DB, liveTables.filter((t) => restoredTables.includes(t)));
  const width = Math.max(...restoredTables.map((t) => t.length));
  console.log(`\n  ${"table".padEnd(width)}  in backup   live now`);
  for (const t of restoredTables) {
    console.log(`  ${t.padEnd(width)}  ${String(restored.get(t)).padStart(9)}  ${String(live.get(t) ?? "-").padStart(9)}`);
  }
  console.log();
  if (restoredMig !== liveMig) {
    console.log("  Note: the backup's schema version differs from the live database's (it was made by another version).");
  }
  const missing = liveTables.filter((t) => !restoredTables.includes(t));
  if (missing.length > 0) console.log(`  Note: tables in live but not in the backup: ${missing.join(", ")}`);
}

async function confirm(question: string, expected: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim() === expected;
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------- commands

function init(): void {
  if (existsSync(ENV_FILE)) throw new UserError(".env.live already exists; not overwriting it.");
  const secret = (n: number) => randomBytes(n).toString("base64url");
  const content = readFileSync(join(ROOT, ".env.live.example"), "utf8")
    .replace(/^# Settings for the live-testing stack.*$/m, `# Settings for the live-testing stack (compose.live.yml). Generated ${new Date().toISOString().slice(0, 10)}. CONTAINS REAL SECRETS.`)
    .replace(/^POSTGRES_PASSWORD=.*$/m, `POSTGRES_PASSWORD=${secret(24)}`)
    .replace(/^API_TOKEN=.*$/m, `API_TOKEN=${secret(32)}`)
    .replace(/^CREDENTIALS_ENCRYPTION_KEYS=.*$/m, `CREDENTIALS_ENCRYPTION_KEYS=k1:${randomBytes(32).toString("base64")}`);
  writeFileSync(ENV_FILE, content, { flag: "wx", mode: 0o600 });
  console.log(`Created ${ENV_FILE} with fresh random secrets (git-ignored).`);
  console.log("Next:");
  console.log("  1. Copy its contents into your password manager (not a cloud-synced folder).");
  console.log("  2. npm run live:up, then sign in at http://localhost:3080 with the API_TOKEN value.");
}

async function backup(): Promise<string> {
  await ensureRunning();
  const dir = backupDir();
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const file = join(dir, `${PREFIX}${stamp}Z.dump`);
  const partial = `${file}.partial`;

  const out = createWriteStream(partial, { mode: 0o600 });
  const written = new Promise<void>((ok, fail) => {
    out.on("finish", ok);
    out.on("error", fail);
  });
  try {
    await compose(["exec", "-T", "postgres", "pg_dump", "-U", USER, "-d", DB, "-Fc"], { stdout: out });
    await written;
    assertDumpFile(partial);
    renameSync(partial, file);
  } catch (e) {
    out.destroy();
    rmSync(partial, { force: true });
    throw e;
  }

  for (const old of listBackups(dir).slice(KEEP)) rmSync(old);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".partial"))) rmSync(join(dir, f), { force: true });
  console.log(`Backup written: ${file} (${size(statSync(file).size)})`);
  return file;
}

async function restoreTest(arg: string | undefined): Promise<void> {
  await ensureRunning();
  const file = arg ? resolve(arg) : listBackups(backupDir())[0];
  if (!file) throw new UserError("No backups found. Run `npm run live:backup` first.");
  assertDumpFile(file);
  console.log(`Restoring ${file} into a scratch database …`);
  try {
    await restoreIntoScratch(file);
    console.log("Restore test PASSED: the backup restores cleanly. (The scratch database has been removed.)");
  } finally {
    await psql("postgres", `DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`).catch(() => {});
  }
}

async function restore(arg: string | undefined): Promise<void> {
  if (!arg) throw new UserError("Usage: npm run live:restore -- <backup file>");
  await ensureRunning();
  const file = resolve(arg);
  assertDumpFile(file);

  console.log(`This replaces the live database with:\n  ${file}`);
  console.log("A backup of the current data is made first, and the current database is kept as");
  console.log(`"${PREVIOUS_DB}" so the restore can be undone.`);
  if (!(await confirm('Type "restore" to continue: ', "restore"))) {
    console.log("Cancelled; nothing changed.");
    return;
  }

  console.log("1/4 Backing up the current data …");
  await backup();
  console.log("2/4 Restoring into a scratch database and verifying …");
  try {
    await restoreIntoScratch(file);
  } catch (e) {
    await psql("postgres", `DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`).catch(() => {});
    throw e;
  }

  console.log("3/4 Stopping the app and swapping databases …");
  await compose(["stop", "api", "worker"]);
  try {
    await psql("postgres", `DROP DATABASE IF EXISTS ${PREVIOUS_DB} WITH (FORCE)`);
    await psql("postgres", `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`);
    await psql("postgres", `ALTER DATABASE ${DB} RENAME TO ${PREVIOUS_DB}`);
    try {
      await psql("postgres", `ALTER DATABASE ${SCRATCH_DB} RENAME TO ${DB}`);
    } catch (e) {
      await psql("postgres", `ALTER DATABASE ${PREVIOUS_DB} RENAME TO ${DB}`).catch(() => {});
      throw e;
    }
  } finally {
    console.log("4/4 Starting the app …");
    await compose(["start", "api", "worker"]);
  }
  console.log(`Restored. The previous database is kept as "${PREVIOUS_DB}" (see docs/LOCAL-TESTING.md to undo or remove it).`);
}

// ---------------------------------------------------------------- main

const [command, arg] = process.argv.slice(2);
const commands: Record<string, () => unknown> = {
  init,
  backup,
  "restore-test": () => restoreTest(arg),
  restore: () => restore(arg),
};

const run = commands[command ?? ""];
if (!run) {
  console.error("Usage: node scripts/live.ts <init | backup | restore-test [file] | restore <file>>");
  process.exit(2);
}
try {
  await run();
} catch (e) {
  console.error(e instanceof UserError ? e.message : e instanceof Error ? e.message : e);
  process.exit(1);
}
