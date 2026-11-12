/**
 * API server entry point. By default the background worker runs in the same
 * process (RUN_WORKER=true); in Docker Compose the worker runs as its own
 * service and the API sets RUN_WORKER=false.
 */
import path from "node:path";
import { bootstrap, onShutdown, PROJECT_ROOT } from "./bootstrap.ts";
import { createApp } from "./http/app.ts";
import { startWorker } from "./worker/scheduler.ts";

const { config, ctx } = await bootstrap("api");

const app = createApp(ctx, {
  apiToken: config.apiToken,
  corsOrigin: config.corsOrigin,
  staticDir: path.join(PROJECT_ROOT, "web", "dist"),
});

const server = app.listen(config.port, config.host, () => {
  ctx.logger.info(`ContractPulse API listening on http://${config.host}:${config.port}`);
});

const worker = config.runWorker
  ? startWorker(ctx, { concurrency: config.workerConcurrency, pollMs: config.workerPollMs, retentionDays: config.checkRetentionDays })
  : null;

onShutdown(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await worker?.stop();
  await ctx.db.close();
});
