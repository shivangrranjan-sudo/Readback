import { createDemoApp } from "./app.ts";

const port = Number(process.env.DEMO_PORT ?? 4000);
// Bind to localhost by default; Docker sets DEMO_HOST=0.0.0.0 on its private network.
const host = process.env.DEMO_HOST ?? "127.0.0.1";
const { app } = createDemoApp();

app.listen(port, host, () => {
  console.log(`Demo API listening on http://${host}:${port}`);
  console.log(`  GET  /users/42              the monitored endpoint`);
  console.log(`  POST /__control/scenario    {"scenario":"missing_field"} to break it`);
  console.log(`  GET  /webhooks              alerts received from ContractPulse`);
});
