import path from "node:path";
import { bootstrap, onShutdown, PROJECT_ROOT } from "./bootstrap.ts";
import { createApp } from "./http/app.ts";
import { startWorker } from "./worker/scheduler.ts";

const { config, ctx } = await bootstrap("api");

const app = createApp(ctx, {
  apiToken: config.apiToken,
  corsOrigin: config.corsOrigin,
  staticDir: path.join(PROJECT_ROOT, "web", "dist"),
  publicStatusPage: config.publicStatusPage,
  trustProxyHops: config.trustProxyHops,
});

const server = app.listen(config.port, config.host, () => {
  ctx.logger.info(`Readback API listening on http://${config.host}:${config.port}`);
});

const worker = config.runWorker
  ? startWorker(ctx, { concurrency: config.workerConcurrency, pollMs: config.workerPollMs, retentionDays: config.checkRetentionDays })
  : null;

onShutdown(async () => {
  // Drop idle keep-alive sockets or close() would wait on them forever.
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  (app.locals.closeStreams as () => void)();
  server.closeIdleConnections();
  const force = setTimeout(() => server.closeAllConnections(), 10_000);
  await closed;
  clearTimeout(force);
  await worker?.stop();
  await ctx.db.close();
});
