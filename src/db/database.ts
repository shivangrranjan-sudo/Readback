/**
 * Thin database abstraction.
 *
 * Production uses node-postgres (`pg`) against a real PostgreSQL server. The
 * test suite uses PGlite — real Postgres compiled to WASM, running in-process —
 * so tests exercise genuine Postgres semantics (constraints, partial indexes,
 * FOR UPDATE SKIP LOCKED, transactions) without requiring Docker.
 *
 * Both are adapted to this small interface; the rest of the code writes plain
 * parameterised SQL and never sees driver specifics.
 */
import pg from "pg";

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Run a script that may contain multiple statements (no parameters). */
  exec(sql: string): Promise<void>;
}

export interface Database extends Queryable {
  /** Run `fn` in a transaction; commits on success, rolls back on throw. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// int8/bigint columns (our ids, counts) arrive as strings by default to avoid
// precision loss beyond 2^53. Our values never get near that, so parse them.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export function createPgDatabase(
  connectionString: string,
  maxConnections = 10,
  onIdleError: (err: Error) => void = (err) => console.error("postgres idle client error:", err.message),
): Database {
  const pool = new pg.Pool({ connectionString, max: maxConnections });
  // An idle pooled connection can die at any time (server restart, network
  // drop). pg reports that as an 'error' event on the pool; with no listener
  // Node treats it as uncaught and kills the process. The pool discards the
  // broken client itself, so logging is all that's needed.
  pool.on("error", onIdleError);
  return {
    async query<T>(sql: string, params?: unknown[]) {
      const r = await pool.query(sql, params);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx: Queryable = {
          async query<R>(sql: string, params?: unknown[]) {
            const r = await client.query(sql, params);
            return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
          },
          async exec(sql: string) {
            await client.query(sql);
          },
        };
        const result = await fn(tx);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * In-process Postgres for tests and zero-setup local development.
 * `dataDir` persists to disk; omit it for a throwaway in-memory database.
 * Development only: PGlite is single-connection and a devDependency.
 */
export async function createPgliteDatabase(dataDir?: string): Promise<Database> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir) (await import("node:fs")).mkdirSync(dataDir, { recursive: true });
  const db = new PGlite(dataDir);
  await db.waitReady;
  type PgliteLike = Pick<typeof db, "query" | "exec">;
  const wrap = (q: PgliteLike): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      const r = await q.query<T>(sql, params);
      // PGlite reports affectedRows = 0 for SELECT; node-postgres reports the row count. Normalise to pg semantics.
      return { rows: r.rows, rowCount: Math.max(r.affectedRows ?? 0, r.rows.length) };
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
  });
  return {
    ...wrap(db),
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PgliteLike))),
    close: () => db.close(),
  };
}

/**
 * DATABASE_URL may be a postgres:// URL, or "pglite:<dir>" / "pglite:memory"
 * for the embedded development database.
 */
export async function createDatabase(url: string, onIdleError?: (err: Error) => void): Promise<Database> {
  if (url.startsWith("pglite:")) {
    const target = url.slice("pglite:".length);
    return createPgliteDatabase(target === "memory" || target === "" ? undefined : target);
  }
  return createPgDatabase(url, undefined, onIdleError);
}
