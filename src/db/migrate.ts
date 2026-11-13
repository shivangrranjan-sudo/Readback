/**
 * Forward-only SQL migrations.
 *
 * Files in /migrations named NNN_description.sql are applied in order and
 * recorded in schema_migrations. Everything runs in ONE transaction holding a
 * transaction-scoped advisory lock, so:
 *  - concurrent runners (API and worker containers starting together)
 *    serialise instead of racing, and
 *  - a failing migration leaves the schema untouched (Postgres DDL is
 *    transactional).
 * A transaction-scoped lock matters with a connection pool: a session lock
 * could be taken on one pooled connection and "released" on another.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Database } from "./database.ts";

const LOCK_ID = 727_101; // arbitrary, app-specific advisory lock key

function migrationsDir(): string {
  // src/db -> ../../migrations ; dist/src/db -> ../../../migrations
  for (const rel of ["../../migrations", "../../../migrations"]) {
    const dir = path.resolve(import.meta.dirname, rel);
    if (existsSync(dir)) return dir;
  }
  throw new Error("migrations directory not found");
}

export async function migrate(db: Database, log: (msg: string) => void = () => {}): Promise<string[]> {
  const dir = migrationsDir();
  const files = readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();

  return db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = new Set(
      (await tx.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    );
    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      await tx.exec(readFileSync(path.join(dir, file), "utf8"));
      await tx.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
      log(`applied migration ${file}`);
      newlyApplied.push(file);
    }
    return newlyApplied;
  });
}
