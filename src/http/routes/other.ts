import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { getIncidentDetail, listIncidents } from "../../incidents/incidentService.ts";
import { badRequest } from "../../lib/errors.ts";
import {
  createChannel,
  deleteChannel,
  listChannels,
  listDeliveries,
  setChannelEnabled,
} from "../../notifications/channelService.ts";
import { createSpec, deleteSpec, getSpec, listSpecs } from "../../specs/specService.ts";
import { createWindow, deleteWindow, endWindow, listWindows, windowCreateSchema } from "../../maintenance/windows.ts";
import { optionalInt, parseBody, parseId } from "../validation.ts";

export function specRoutes(ctx: AppContext): Router {
  const r = Router();
  const createSchema = z.object({
    name: z.string().trim().min(1).max(200),
    /** The spec itself: a JSON object, or a JSON/YAML string. */
    document: z.union([z.string().min(1).max(2_000_000), z.record(z.string(), z.unknown())]),
  });

  r.get("/specs", async (_req, res) => res.json({ specs: await listSpecs(ctx) }));
  r.post("/specs", async (req, res) => {
    res.status(201).json({ spec: await createSpec(ctx, parseBody(createSchema, req.body)) });
  });
  r.get("/specs/:id", async (req, res) => res.json({ spec: await getSpec(ctx, parseId(req.params.id)) }));
  r.delete("/specs/:id", async (req, res) => {
    await deleteSpec(ctx, parseId(req.params.id));
    res.status(204).end();
  });
  return r;
}

export function incidentRoutes(ctx: AppContext): Router {
  const r = Router();
  r.get("/incidents", async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    if (status && status !== "open" && status !== "resolved") throw badRequest("Invalid status filter");
    res.json({
      incidents: await listIncidents(ctx.db, {
        status,
        monitorId: optionalInt(req.query.monitorId, "monitorId"),
        limit: optionalInt(req.query.limit, "limit"),
      }),
    });
  });
  r.get("/incidents/:id", async (req, res) => res.json(await getIncidentDetail(ctx.db, parseId(req.params.id))));
  return r;
}

export function notificationRoutes(ctx: AppContext): Router {
  const r = Router();
  const createSchema = z.object({
    name: z.string().trim().min(1).max(200),
    url: z.string().trim().min(1).max(2048),
    enabled: z.boolean().optional(),
  }).strict();

  r.get("/notification-channels", async (_req, res) => res.json({ channels: await listChannels(ctx) }));
  r.post("/notification-channels", async (req, res) => {
    const { channel, signingSecret } = await createChannel(ctx, parseBody(createSchema, req.body));
    res.status(201).json({
      channel,
      signingSecret,
      note: "Store this signing secret now; it will not be shown again. Verify the X-ContractPulse-Signature header with it.",
    });
  });
  r.patch("/notification-channels/:id", async (req, res) => {
    const { enabled } = parseBody(z.object({ enabled: z.boolean() }).strict(), req.body);
    res.json({ channel: await setChannelEnabled(ctx, parseId(req.params.id), enabled) });
  });
  r.delete("/notification-channels/:id", async (req, res) => {
    await deleteChannel(ctx, parseId(req.params.id));
    res.status(204).end();
  });
  r.get("/notifications", async (req, res) => {
    res.json({ notifications: await listDeliveries(ctx, optionalInt(req.query.limit, "limit")) });
  });
  return r;
}

export function maintenanceRoutes(ctx: AppContext): Router {
  const r = Router();
  r.get("/maintenance-windows", async (req, res) => {
    const state = z.enum(["active", "upcoming", "past"]).optional().safeParse(req.query.state);
    if (!state.success) throw badRequest("Invalid state filter (active | upcoming | past)");
    res.json({ windows: await listWindows(ctx.db, { monitorId: optionalInt(req.query.monitorId, "monitorId"), state: state.data }) });
  });
  r.post("/maintenance-windows", async (req, res) => {
    res.status(201).json({ window: await createWindow(ctx, parseBody(windowCreateSchema, req.body)) });
  });
  r.post("/maintenance-windows/:id/end", async (req, res) => {
    res.json({ window: await endWindow(ctx, parseId(req.params.id)) });
  });
  r.delete("/maintenance-windows/:id", async (req, res) => {
    await deleteWindow(ctx, parseId(req.params.id));
    res.status(204).end();
  });
  return r;
}
