// Polls a few high-water marks because checks run in the worker process, not here.
import type { Request, Response } from "express";
import type { AppContext } from "../context.ts";

export interface EventHub {
  handler: (req: Request, res: Response) => void;
  close: () => void;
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
    last = null;
    void poll();
    timer = setInterval(() => void poll(), intervalMs);
    // keepalive so proxies don't close an idle stream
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
