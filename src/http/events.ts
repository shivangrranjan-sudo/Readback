/**
 * Live updates for the dashboard over Server-Sent Events (SSE).
 *
 * GET /api/events keeps the response open and writes a small "change" event
 * whenever something the dashboard shows has changed, so pages refresh at
 * once instead of waiting for their next poll.
 *
 * How changes are detected: checks run in the worker, which may be a
 * different process (or machine) from the API, so an in-memory event bus
 * would miss them. Instead ONE cheap query per interval reads a few
 * high-water marks (newest check id, newest incident event, last monitor
 * edit...) and compares them with the previous reading. That works with any
 * number of API and worker processes, needs no extra infrastructure, and
 * costs the same whether 1 or 100 browsers are connected. The watcher only
 * runs while someone is listening.
 *
 * The event carries no data — just which areas changed. The browser then
 * re-fetches through the normal authenticated API, so nothing new is exposed.
 */
import type { Request, Response } from "express";
import type { AppContext } from "../context.ts";

export interface EventHub {
  handler: (req: Request, res: Response) => void;
  /** End all open streams (graceful shutdown). */
  close: () => void;
  /** Take one reading now and notify listeners if anything changed (tests). */
  poll: () => Promise<void>;
  subscribers: () => number;
}

type Marks = Record<"checks" | "incidents" | "monitors" | "notifications" | "maintenance" | "specs", string>;

const MARKS_SQL = `
  SELECT
    (SELECT COALESCE(max(id), 0) FROM checks)::text AS checks,
    (SELECT COALESCE(max(id), 0) FROM incident_events)::text AS incidents,
    (SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM monitors) AS monitors,
    (SELECT count(*) || ':' || COALESCE(max(id), 0) || ':' || count(*) FILTER (WHERE status = 'pending') FROM notifications) AS notifications,
    (SELECT count(*) || ':' || COALESCE(max(id), 0) || ':' || COALESCE(max(ends_at)::text, '') FROM maintenance_windows) AS maintenance,
    (SELECT count(*) || ':' || COALESCE(max(id), 0) FROM openapi_specs) AS specs`;

export function createEventHub(ctx: AppContext, opts: { intervalMs?: number; heartbeatMs?: number; maxSubscribers?: number } = {}): EventHub {
  const intervalMs = opts.intervalMs ?? 2000;
  const heartbeatMs = opts.heartbeatMs ?? 20_000;
  const maxSubscribers = opts.maxSubscribers ?? 200;
  const clients = new Set<Response>();
  let last: Marks | null = null;
  let timer: NodeJS.Timeout | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let polling = false;

  const send = (text: string) => {
    for (const res of clients) res.write(text);
  };

  const poll = async () => {
    if (polling) return; // a slow query must not pile up behind itself
    polling = true;
    try {
      const r = await ctx.db.query<Marks>(MARKS_SQL);
      const now = r.rows[0]!;
      if (last) {
        const changed = (Object.keys(now) as (keyof Marks)[]).filter((k) => now[k] !== last![k]);
        if (changed.length > 0) send(`event: change\ndata: ${JSON.stringify({ changed })}\n\n`);
      }
      last = now;
    } catch (err) {
      ctx.logger.warn("live update poll failed", { error: err });
    } finally {
      polling = false;
    }
  };

  const start = () => {
    if (timer) return;
    last = null; // first reading after a quiet period is only a reference point
    void poll();
    timer = setInterval(() => void poll(), intervalMs);
    // Comment lines keep proxies and load balancers from closing an idle stream.
    heartbeat = setInterval(() => send(": keep-alive\n\n"), heartbeatMs);
    timer.unref();
    heartbeat.unref();
  };

  const stop = () => {
    if (timer) clearInterval(timer);
    if (heartbeat) clearInterval(heartbeat);
    timer = heartbeat = null;
  };

  return {
    handler(req, res) {
      if (clients.size >= maxSubscribers) {
        return void res.status(503).json({ error: { code: "too_many_streams", message: "Too many live connections" } });
      }
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no", // tell nginx-style proxies not to buffer the stream
      });
      res.write("retry: 3000\n\nevent: ready\ndata: {}\n\n");
      clients.add(res);
      start();
      req.on("close", () => {
        clients.delete(res);
        if (clients.size === 0) stop();
      });
    },
    close() {
      stop();
      for (const res of clients) res.end();
      clients.clear();
    },
    poll,
    subscribers: () => clients.size,
  };
}
