import type { AppContext } from "../context.ts";
import { getOperationValidator, parseOpenApiDocument, SpecError, type OperationValidator } from "../contract/openapi.ts";
import type { Queryable } from "../db/database.ts";
import { badRequest, conflict, notFound } from "../lib/errors.ts";

export interface SpecSummary {
  id: number;
  name: string;
  title: string | null;
  specVersion: string | null;
  openapiVersion: string;
  contentHash: string;
  createdAt: Date;
}

interface SpecRow {
  id: number;
  name: string;
  title: string | null;
  spec_version: string | null;
  openapi_version: string;
  content_hash: string;
  created_at: Date;
  document?: Record<string, unknown>;
}

const mapSpec = (r: SpecRow): SpecSummary => ({
  id: r.id,
  name: r.name,
  title: r.title,
  specVersion: r.spec_version,
  openapiVersion: r.openapi_version,
  contentHash: r.content_hash,
  createdAt: r.created_at,
});

const SUMMARY_COLUMNS = "id, name, title, spec_version, openapi_version, content_hash, created_at";

export async function createSpec(ctx: AppContext, input: { name: string; document: string | Record<string, unknown> }) {
  let parsed;
  try {
    parsed = parseOpenApiDocument(input.document);
  } catch (err) {
    if (err instanceof SpecError) throw badRequest(err.message);
    throw err;
  }
  const r = await ctx.db.query<SpecRow>(
    `INSERT INTO openapi_specs (name, title, spec_version, openapi_version, document, content_hash)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING ${SUMMARY_COLUMNS}`,
    [input.name, parsed.title, parsed.version, parsed.openapiVersion, JSON.stringify(parsed.document), parsed.contentHash],
  );
  return { ...mapSpec(r.rows[0]!), operations: parsed.operations };
}

export async function listSpecs(ctx: AppContext): Promise<SpecSummary[]> {
  const r = await ctx.db.query<SpecRow>(`SELECT ${SUMMARY_COLUMNS} FROM openapi_specs ORDER BY id`);
  return r.rows.map(mapSpec);
}

export async function getSpec(ctx: AppContext, id: number) {
  const r = await ctx.db.query<SpecRow>(`SELECT ${SUMMARY_COLUMNS}, document FROM openapi_specs WHERE id = $1`, [id]);
  if (!r.rows[0]) throw notFound("OpenAPI spec");
  const parsed = parseOpenApiDocument(r.rows[0].document!);
  return { ...mapSpec(r.rows[0]), operations: parsed.operations, document: r.rows[0].document };
}

export async function deleteSpec(ctx: AppContext, id: number): Promise<void> {
  const used = await ctx.db.query("SELECT 1 FROM monitors WHERE openapi_spec_id = $1 LIMIT 1", [id]);
  if (used.rowCount > 0) throw conflict("Spec is used by one or more monitors");
  const r = await ctx.db.query("DELETE FROM openapi_specs WHERE id = $1", [id]);
  if (r.rowCount === 0) throw notFound("OpenAPI spec");
}

/** Load (from cache when possible) the validator for a monitor's OpenAPI target. */
export async function loadValidator(
  db: Queryable,
  target: { specId: number; method: string; path: string },
): Promise<OperationValidator> {
  const r = await db.query<{ document: Record<string, unknown>; openapi_version: string; content_hash: string }>(
    "SELECT document, openapi_version, content_hash FROM openapi_specs WHERE id = $1",
    [target.specId],
  );
  const row = r.rows[0];
  if (!row) throw new SpecError(`OpenAPI spec ${target.specId} no longer exists`);
  return getOperationValidator(
    { document: row.document, openapiVersion: row.openapi_version, contentHash: row.content_hash },
    target.method,
    target.path,
  );
}
