// Needs npm run demo-api and npm run dev running.
import { readFileSync } from "node:fs";
import path from "node:path";

const API = process.env.READBACK_URL ?? "http://127.0.0.1:3000";
const DEMO = process.env.DEMO_API_URL ?? "http://127.0.0.1:4000";
// differs inside Docker
const DEMO_FROM_API = process.env.DEMO_API_INTERNAL_URL ?? DEMO;
const TOKEN = process.env.API_TOKEN;
if (!TOKEN) {
  console.error("API_TOKEN must be set (run with: node --env-file=.env scripts/demo.ts)");
  process.exit(1);
}

const c = { dim: "\x1b[2m", bold: "\x1b[1m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", cyan: "\x1b[36m", reset: "\x1b[0m" };
const say = (s: string) => console.log(`\n${c.bold}${c.cyan}▶ ${s}${c.reset}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T = any>(method: string, p: string, body?: unknown): Promise<T> {
  const res = await fetch(API + p, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(`${method} ${p} → ${res.status}: ${JSON.stringify(json)}`);
  return json as T;
}

async function scenario(name: string) {
  const res = await fetch(`${DEMO}/__control/scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scenario: name }),
  });
  if (!res.ok) throw new Error(`Could not set demo scenario: HTTP ${res.status}`);
  console.log(`${c.yellow}  demo API scenario → ${name}${c.reset}`);
}

function printCheck(check: any, incident: any) {
  const color = check.status === "passed" ? c.green : check.status === "degraded" ? c.yellow : c.red;
  console.log(`  check #${check.id}: ${color}${check.status.toUpperCase()}${c.reset} HTTP ${check.httpStatus ?? "-"} in ${check.latencyMs ?? "-"}ms`);
  if (check.errorMessage) console.log(`  ${c.dim}${check.errorMessage}${c.reset}`);
  for (const i of check.contractIssues ?? []) console.log(`    ✗ ${i.message}`);
  for (const a of (check.assertionResults ?? []).filter((x: any) => !x.passed)) console.log(`    ✗ ${a.message}`);
  for (const ch of check.schemaChanges ?? []) console.log(`    Δ [${ch.severity}] ${ch.message}`);
  if (incident) console.log(`  incident #${incident.id}: ${incident.action}`);
}

// the worker may already be checking a new monitor (409), so retry
async function runCheck(monitorId: number): Promise<{ check: any; incident: { id: number; action: string } | null }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}/api/monitors/${monitorId}/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    if (res.status === 409 && attempt < 40) {
      await pause(250);
      continue;
    }
    const json: any = await res.json();
    if (!res.ok) throw new Error(`check failed → ${res.status}: ${JSON.stringify(json)}`);
    printCheck(json.check, json.incident);
    return json;
  }
}

async function findOrCreate(
  listPath: string,
  listKey: string,
  match: (x: any) => boolean,
  body: unknown,
  resultKey: string,
): Promise<{ item: any; created: boolean }> {
  const list = await api(`GET`, listPath);
  const existing = (list[listKey] as any[]).find(match);
  if (existing) return { item: existing, created: false };
  return { item: (await api("POST", listPath, body))[resultKey], created: true };
}

async function main() {
  await scenario("normal");
  await fetch(`${DEMO}/webhooks`, { method: "DELETE" });

  say("Register a webhook channel (the demo API doubles as the receiver)");
  const hookUrl = `${DEMO_FROM_API}/webhooks`;
  const ch = await findOrCreate("/api/notification-channels", "channels", (x) => x.url === hookUrl, { name: "Demo receiver", url: hookUrl }, "channel");
  console.log(`  channel #${ch.item.id} → ${ch.item.url}${ch.created ? "" : " (reused)"}`);
  // clean up duplicate channels left by older runs
  const { channels } = await api<{ channels: any[] }>("GET", "/api/notification-channels");
  for (const dup of channels.filter((x) => x.url === hookUrl && x.name === "Demo receiver" && x.id !== ch.item.id)) {
    await api("DELETE", `/api/notification-channels/${dup.id}`);
    console.log(`  ${c.dim}removed duplicate demo channel #${dup.id}${c.reset}`);
  }

  say("Upload the OpenAPI contract");
  const specText = readFileSync(path.join(import.meta.dirname, "../demo-api/openapi.yaml"), "utf8");
  const sp = await findOrCreate("/api/specs", "specs", (x) => x.name === "Demo Users API", { name: "Demo Users API", document: specText }, "spec");
  console.log(`  spec #${sp.item.id}: ${sp.item.title}${sp.created ? "" : " (reused)"}`);

  say("Create a monitor bound to GET /users/{id}, with a custom assertion");
  const monitorUrl = `${DEMO_FROM_API}/users/42`;
  const mo = await findOrCreate(
    "/api/monitors",
    "monitors",
    (x) => x.name === "Demo: get user" && x.url === monitorUrl,
    {
      name: "Demo: get user",
      url: monitorUrl,
      openapi: { specId: sp.item.id, method: "GET", path: "/users/{id}" },
      assertions: [{ path: "active", operator: "equals", expected: true }],
      baselineSamples: 1,
      intervalSeconds: 3600,
      maxRetries: 0,
    },
    "monitor",
  );
  const monitorId: number = mo.item.id;
  console.log(`  monitor #${monitorId}${mo.created ? "" : " (reused)"}`);

  say("Healthy check");
  await runCheck(monitorId);

  say("Break the API: rename `name` → `fullName` (still HTTP 200!)");
  await scenario("renamed_field");
  const broken = await runCheck(monitorId);

  say("It keeps failing — same incident, no duplicate alert");
  await runCheck(monitorId);

  say("Restore the API");
  await scenario("normal");
  await runCheck(monitorId);

  say("Webhooks received by the demo API");
  // outbox delivery is async
  const incidentId = broken.incident?.id;
  let mine: any[] = [];
  for (let i = 0; i < 40; i++) {
    const hooks = (await (await fetch(`${DEMO}/webhooks`)).json()) as { webhooks: any[] };
    mine = hooks.webhooks.filter((w) => w.body?.incident?.id === incidentId).reverse();
    if (mine.length >= 2) break;
    await pause(250);
  }
  if (mine.length === 0) console.log(`  ${c.dim}(none yet: is the worker running? RUN_WORKER=true, or npm run worker)${c.reset}`);
  for (const w of mine) {
    console.log(`  ${w.headers.event}  incident #${w.body.incident.id}  "${w.body.incident.title}"  sig=${String(w.headers.signature).slice(0, 24)}…`);
  }

  say(`Done. Incident #${incidentId}: opened once, alerted once, resolved once. Open the dashboard to explore.`);
}

try {
  await main();
} catch (err) {
  console.error(`\n${c.red}Demo failed: ${(err as Error).message}${c.reset}`);
  if ((err as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") {
    console.error("Is everything running?  npm run demo-api  and  npm run dev  (in separate terminals)");
  }
  await scenario("normal").catch(() => {});
  process.exitCode = 1;
}
