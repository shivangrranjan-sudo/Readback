/** Standalone worker process: scheduled checks + webhook delivery, no HTTP server. */
import { bootstrap, onShutdown } from "./bootstrap.ts";
import { startWorker } from "./worker/scheduler.ts";

const { config, ctx } = await bootstrap("worker");
const worker = startWorker(ctx, { concurrency: config.workerConcurrency, pollMs: config.workerPollMs, retentionDays: config.checkRetentionDays });

onShutdown(async () => {
  await worker.stop();
  await ctx.db.close();
});
