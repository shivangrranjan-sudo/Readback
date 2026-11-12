/**
 * Maintenance windows: planned periods during which a monitor (or every
 * monitor, when monitor_id is NULL) is still checked, but results don't
 * drive incidents or alerts. See checkService for how they're applied.
 */
import { z } from "zod";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/database.ts";
import { badRequest, notFound } from "../lib/errors.ts";

export interface MaintenanceWindow {
  id: number;
  monitorId: number | null;
  startsAt: Date;
  endsAt: Date;
  reason: string | null;
  createdAt: Date;
}

const COLUMNS = `id, monitor_id AS "monitorId", starts_at AS "startsAt", ends_at AS "endsAt", reason, created_at AS "createdAt"`;
const MAX_DURATION_MS = 31 * 24 * 3600_000;

export const windowCreateSchema = z
  .object({
    monitorId: z.number().int().positive().nullable().default(null),
    startsAt: z.coerce.date().optional(),
    endsAt: z.coerce.date(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

/** The window currently covering this monitor, if any. */
export async function activeWindow(db: Queryable, monitorId: number): Promise<MaintenanceWindow | null> {
  const r = await db.query<MaintenanceWindow>(
    `SELECT ${COLUMNS} FROM maintenance_windows
      WHERE (monitor_id = $1 OR monitor_id IS NULL) AND starts_at <= now() AND ends_at > now()
      ORDER BY ends_at DESC LIMIT 1`,
    [monitorId],
  );
  return r.rows[0] ?? null;
}

export async function createWindow(ctx: AppContext, input: z.infer<typeof windowCreateSchema>): Promise<MaintenanceWindow> {
  const startsAt = input.startsAt ?? new Date();
  if (input.endsAt.getTime() <= startsAt.getTime()) throw badRequest("endsAt must be after startsAt");
  if (input.endsAt.getTime() <= Date.now()) throw badRequest("endsAt must be in the future");
  if (input.endsAt.getTime() - startsAt.getTime() > MAX_DURATION_MS) throw badRequest("A maintenance window can last at most 31 days");
  if (input.monitorId !== null) {
    const m = await ctx.db.query("SELECT 1 FROM monitors WHERE id = $1", [input.monitorId]);
    if (m.rowCount === 0) throw badRequest(`Monitor ${input.monitorId} does not exist`);
  }
  const r = await ctx.db.query<MaintenanceWindow>(
    `INSERT INTO maintenance_windows (monitor_id, starts_at, ends_at, reason) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
    [input.monitorId, startsAt, input.endsAt, input.reason ?? null],
  );
  ctx.logger.info("maintenance window created", { windowId: r.rows[0]!.id, monitorId: input.monitorId });
  return r.rows[0]!;
}

export async function listWindows(
  db: Queryable,
  filter: { monitorId?: number; state?: "active" | "upcoming" | "past" } = {},
): Promise<MaintenanceWindow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.monitorId) {
    params.push(filter.monitorId);
    where.push(`(monitor_id = $${params.length} OR monitor_id IS NULL)`);
  }
  if (filter.state === "active") where.push("starts_at <= now() AND ends_at > now()");
  if (filter.state === "upcoming") where.push("starts_at > now()");
  if (filter.state === "past") where.push("ends_at <= now()");
  const r = await db.query<MaintenanceWindow>(
    `SELECT ${COLUMNS} FROM maintenance_windows ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY starts_at DESC LIMIT 200`,
    params,
  );
  return r.rows;
}

/** End a window now (keeps it in history). */
export async function endWindow(ctx: AppContext, id: number): Promise<MaintenanceWindow> {
  const r = await ctx.db.query<MaintenanceWindow>(
    // Ending an upcoming window cancels it: pull its start back so it stays a
    // valid (ends > starts), already-finished interval in history.
    `UPDATE maintenance_windows
        SET starts_at = LEAST(starts_at, now() - interval '1 millisecond'),
            ends_at = LEAST(ends_at, now())
      WHERE id = $1 RETURNING ${COLUMNS}`,
    [id],
  );
  if (!r.rows[0]) throw notFound("Maintenance window");
  return r.rows[0];
}

export async function deleteWindow(ctx: AppContext, id: number): Promise<void> {
  const r = await ctx.db.query("DELETE FROM maintenance_windows WHERE id = $1", [id]);
  if (r.rowCount === 0) throw notFound("Maintenance window");
}
