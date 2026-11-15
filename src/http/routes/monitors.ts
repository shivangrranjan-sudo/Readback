import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { acceptDrift, getCurrentBaseline, getDrift, listBaselines, listDrifts, resetBaseline } from "../../drift/baselineService.ts";
import { listContracts } from "../../drift/contracts.ts";
import { badRequest } from "../../lib/errors.ts";
import { dashboardSummary, fleetTimeline, getCheck, latencyOverview, listChecks } from "../../monitoring/checkQueries.ts";
import { executeMonitorCheck } from "../../monitoring/checkService.ts";
import { listActivity } from "../../monitoring/activity.ts";
import { coverageReport } from "../../monitoring/coverage.ts";
import { monitorHistory } from "../../maintenance/retention.ts";
import { monitorTestSchema, testMonitorConfig } from "../../monitoring/testRun.ts";
import { monitorCreateSchema, monitorPatchSchema } from "../../monitors/monitorInput.ts";
import { exportAsYaml, exportMonitors, importMonitors } from "../../monitors/portability.ts";
import {
  createMonitor,
  deleteMonitor,
  getMonitor,
  listMonitors,
  publicMonitor,
  resetLatencyBaseline,
  updateMonitor,
} from "../../monitors/monitorService.ts";
import { optionalInt, parseBody, parseId } from "../validation.ts";

export function monitorRoutes(ctx: AppContext): Router {
  const r = Router();

  r.get("/dashboard", async (_req, res) => {
    res.json({ monitors: await dashboardSummary(ctx.db) });
  });

  // Every check across all monitors in the last N minutes (the fleet timeline).
  r.get("/timeline", async (req, res) => {
    const q = z.object({ minutes: z.coerce.number().int().min(5).max(1440).default(60) }).safeParse(req.query);
    if (!q.success) throw badRequest("Invalid timeline query (minutes 5-1440)");
    res.json(await fleetTimeline(ctx.db, q.data.minutes));
  });

  // Was Readback watching? Gaps, coverage and the worker's heartbeat.
  r.get("/coverage", async (req, res) => {
    const q = z.object({ hours: z.coerce.number().int().min(1).max(2160).default(24) }).safeParse(req.query);
    if (!q.success) throw badRequest("Invalid coverage query (hours 1-2160)");
    res.json(await coverageReport(ctx.db, q.data.hours));
  });

  // The "Recent activity" feed on the Monitors page.
  r.get("/activity", async (req, res) => {
    res.json({ items: await listActivity(ctx.db, optionalInt(req.query.limit, "limit")) });
  });

  r.get("/monitors", async (_req, res) => {
    const monitors = await listMonitors(ctx.db);
    res.json({ count: monitors.length, monitors: monitors.map(publicMonitor) });
  });

  r.post("/monitors", async (req, res) => {
    const input = parseBody(monitorCreateSchema, req.body);
    const monitor = await createMonitor(ctx, input);
    res.status(201).json({ monitor: publicMonitor(monitor) });
  });

  // Monitors as code: download every monitor's configuration (no secrets)...
  r.get("/monitors/export", async (req, res) => {
    const doc = await exportMonitors(ctx);
    if (req.query.format === "json") return void res.json(doc);
    res.setHeader("content-disposition", 'attachment; filename="readback-monitors.yaml"');
    res.type("application/yaml").send(exportAsYaml(doc));
  });

  // ...and apply such a document: existing names are updated, new names created.
  r.post("/monitors/import", async (req, res) => {
    const input = parseBody(
      z.object({
        document: z.union([z.string().min(1).max(2_000_000), z.record(z.string(), z.unknown())]),
        dryRun: z.boolean().optional(),
      }).strict(),
      req.body,
    );
    const result = await importMonitors(ctx, input);
    res.status(result.errors.length > 0 ? 422 : 200).json(result);
  });

  // Try a configuration once without saving anything (the form's "Test" button).
  r.post("/monitors/test", async (req, res) => {
    const outcome = await testMonitorConfig(ctx, parseBody(monitorTestSchema, req.body));
    res.json({ result: outcome });
  });

  r.get("/monitors/:id", async (req, res) => {
    const id = parseId(req.params.id);
    const monitor = await getMonitor(ctx.db, id);
    const baseline = await getCurrentBaseline(ctx.db, id);
    res.json({
      monitor: publicMonitor(monitor),
      baseline: baseline && { id: baseline.id, version: baseline.version, status: baseline.status, sampleCount: baseline.sampleCount },
    });
  });

  r.patch("/monitors/:id", async (req, res) => {
    const patch = parseBody(monitorPatchSchema, req.body);
    res.json({ monitor: publicMonitor(await updateMonitor(ctx, parseId(req.params.id), patch)) });
  });

  r.delete("/monitors/:id", async (req, res) => {
    await deleteMonitor(ctx, parseId(req.params.id));
    res.status(204).end();
  });

  r.post("/monitors/:id/check", async (req, res) => {
    const id = parseId(req.params.id);
    const { checkId, transition, maintenanceWindowId } = await executeMonitorCheck(ctx, id, "manual");
    res.status(201).json({
      check: await getCheck(ctx.db, checkId),
      maintenanceWindowId,
      incident: transition.incident && { id: transition.incident.id, status: transition.incident.status, action: transition.action.type },
    });
  });

  r.get("/monitors/:id/checks", async (req, res) => {
    const id = parseId(req.params.id);
    await getMonitor(ctx.db, id);
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    if (status && !["passed", "degraded", "failed"].includes(status)) throw badRequest("Invalid status filter");
    res.json(
      await listChecks(ctx.db, id, {
        limit: optionalInt(req.query.limit, "limit"),
        beforeId: optionalInt(req.query.before, "before"),
        status,
      }),
    );
  });

  r.get("/checks/:checkId", async (req, res) => {
    res.json({ check: await getCheck(ctx.db, parseId(req.params.checkId, "check id")) });
  });

  r.get("/monitors/:id/latency", async (req, res) => {
    res.json(await latencyOverview(ctx.db, parseId(req.params.id), optionalInt(req.query.points, "points")));
  });

  r.get("/monitors/:id/history", async (req, res) => {
    const id = parseId(req.params.id);
    await getMonitor(ctx.db, id);
    const q = z.object({
      days: z.coerce.number().int().min(1).max(3650).default(30),
      resolution: z.enum(["hour", "day"]).default("day"),
    }).safeParse(req.query);
    if (!q.success) throw badRequest("Invalid history query (days 1-3650, resolution hour|day)");
    res.json(await monitorHistory(ctx.db, id, q.data));
  });

  r.post("/monitors/:id/latency/reset", async (req, res) => {
    res.json({ monitor: publicMonitor(await resetLatencyBaseline(ctx, parseId(req.params.id))) });
  });

  // ---- inferred schema baselines and drift
  r.get("/monitors/:id/baselines", async (req, res) => {
    const id = parseId(req.params.id);
    await getMonitor(ctx.db, id);
    res.json({ baselines: await listBaselines(ctx.db, id) });
  });

  r.post("/monitors/:id/baselines/reset", async (req, res) => {
    await resetBaseline(ctx, parseId(req.params.id));
    res.status(204).end();
  });

  r.get("/monitors/:id/drifts", async (req, res) => {
    const id = parseId(req.params.id);
    await getMonitor(ctx.db, id);
    const status = z.enum(["open", "accepted", "superseded"]).optional().safeParse(req.query.status);
    if (!status.success) throw badRequest("Invalid status filter");
    res.json({ drifts: await listDrifts(ctx.db, id, status.data) });
  });

  r.get("/drifts/:driftId", async (req, res) => {
    res.json({ drift: await getDrift(ctx.db, parseId(req.params.driftId, "drift id")) });
  });

  r.post("/drifts/:driftId/accept", async (req, res) => {
    res.json(await acceptDrift(ctx, parseId(req.params.driftId, "drift id")));
  });

  // Value drift: fields that started arriving null or empty (counts only, never values).
  r.get("/monitors/:id/value-drifts", async (req, res) => {
    const id = parseId(req.params.id);
    const rows = await ctx.db.query(
      `SELECT id, path, kind, before_rate AS "beforeRate", after_rate AS "afterRate", status,
              first_check_id AS "firstCheckId", first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt", resolved_at AS "resolvedAt"
         FROM value_drifts WHERE monitor_id = $1 ORDER BY (status = 'open') DESC, first_seen_at DESC LIMIT 50`,
      [id],
    );
    res.json({ valueDrifts: rows.rows });
  });

  // Learned response shapes for the contract lockfile (`readback lock pull`). No secrets.
  r.get("/contracts", async (_req, res) => {
    res.json({ contracts: await listContracts(ctx) });
  });

  return r;
}
