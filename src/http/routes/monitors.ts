import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { acceptDrift, getCurrentBaseline, getDrift, listBaselines, listDrifts, resetBaseline } from "../../drift/baselineService.ts";
import { badRequest } from "../../lib/errors.ts";
import { dashboardSummary, getCheck, latencyOverview, listChecks } from "../../monitoring/checkQueries.ts";
import { executeMonitorCheck } from "../../monitoring/checkService.ts";
import { monitorHistory } from "../../maintenance/retention.ts";
import { monitorCreateSchema, monitorPatchSchema } from "../../monitors/monitorInput.ts";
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

  r.get("/monitors", async (_req, res) => {
    const monitors = await listMonitors(ctx.db);
    res.json({ count: monitors.length, monitors: monitors.map(publicMonitor) });
  });

  r.post("/monitors", async (req, res) => {
    const input = parseBody(monitorCreateSchema, req.body);
    const monitor = await createMonitor(ctx, input);
    res.status(201).json({ monitor: publicMonitor(monitor) });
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

  return r;
}
