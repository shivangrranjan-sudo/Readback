/**
 * Controlled demo API.
 *
 * A deliberately misbehaving service used for demos and deterministic
 * integration tests. Its behaviour is switched at runtime through
 * POST /__control/scenario, so a reviewer can watch Readback detect each
 * kind of regression and then recover when the scenario is reset.
 *
 * It also includes a tiny webhook receiver (/webhooks) so alert delivery can be
 * demonstrated without any third-party service.
 *
 * This is a test fixture: it is NOT part of Readback's security boundary
 * and should only ever listen on localhost / an internal Docker network.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";

export const SCENARIOS = {
  normal: "Valid response matching the contract",
  missing_field: "Required field `email` is missing",
  wrong_type: "`id` is returned as a string instead of a number",
  renamed_field: "`name` renamed to `fullName`",
  extra_field: "New, non-breaking field `nickname` added",
  nullable_field: "`email` is null",
  nested_change: "`address.city` changed from string to object",
  http_500: "HTTP 500 Internal Server Error",
  http_404: "HTTP 404 Not Found",
  html_response: "HTML error page with HTTP 200",
  invalid_json: "Malformed JSON body",
  slow: "Valid response after a 1.5 second delay (latency spike)",
  timeout: "Never responds within a reasonable time (30s)",
  deprecated: "Valid response, but the headers announce a deprecation and a shutdown in 30 days",
  empty_roles: "`roles` is always an empty list (same shape, different values)",
} as const;

export type Scenario = keyof typeof SCENARIOS;

const baseUser = () => ({
  id: 42,
  name: "Alex Rivera",
  email: "alex@example.com",
  active: true,
  roles: ["admin", "editor"],
  address: { city: "Hyderabad", postcode: "500032" },
  createdAt: "2024-01-15T10:30:00Z",
});

export function createDemoApp(opts: { slowMs?: number; timeoutMs?: number } = {}) {
  const slowMs = opts.slowMs ?? 1500;
  const hangMs = opts.timeoutMs ?? 30_000;
  let scenario: Scenario = "normal";
  const webhooks: { receivedAt: string; headers: Record<string, unknown>; body: unknown }[] = [];
  const pending = new Set<NodeJS.Timeout>();
  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        pending.delete(t);
        resolve();
      }, ms);
      pending.add(t);
    });

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json());

  app.get("/__control/scenario", (_req, res) => {
    res.json({ scenario, available: SCENARIOS });
  });

  app.post("/__control/scenario", (req, res) => {
    const next = req.body?.scenario;
    if (typeof next !== "string" || !Object.hasOwn(SCENARIOS, next)) {
      return void res.status(400).json({ error: "Unknown scenario", available: Object.keys(SCENARIOS) });
    }
    scenario = next as Scenario;
    res.json({ scenario, description: SCENARIOS[scenario] });
  });

  app.get("/openapi.yaml", (_req, res) => {
    res.type("application/yaml").send(readFileSync(path.join(import.meta.dirname, "openapi.yaml"), "utf8"));
  });

  app.get("/users/:id", async (_req, res) => {
    res.setHeader("x-ratelimit-remaining", "99");
    const user: Record<string, unknown> = baseUser();
    switch (scenario) {
      case "normal":
        return void res.json(user);
      case "missing_field":
        delete user.email;
        return void res.json(user);
      case "wrong_type":
        return void res.json({ ...user, id: "42" });
      case "renamed_field": {
        const { name, ...rest } = user;
        return void res.json({ ...rest, fullName: name });
      }
      case "extra_field":
        return void res.json({ ...user, nickname: "Al" });
      case "nullable_field":
        return void res.json({ ...user, email: null });
      case "nested_change":
        return void res.json({ ...user, address: { city: { name: "Hyderabad" }, postcode: "500032" } });
      case "http_500":
        return void res.status(500).json({ error: "Internal Server Error" });
      case "http_404":
        return void res.status(404).json({ error: "Not Found" });
      case "html_response":
        return void res.status(200).type("html").send("<html><body><h1>Maintenance</h1></body></html>");
      case "invalid_json":
        return void res.status(200).type("application/json").send('{"id": 42, "name": "Alex"');
      case "slow":
        await delay(slowMs);
        return void res.json(user);
      case "timeout":
        await delay(hangMs);
        return void res.json(user);
      case "deprecated":
        res.setHeader("deprecation", "@1767225600"); // 1 Jan 2026 (RFC 9745 date)
        res.setHeader("sunset", new Date(Date.now() + 30 * 86_400_000).toUTCString());
        res.setHeader("link", '<https://demo.example/docs/migrate-to-v2>; rel="deprecation"; type="text/html"');
        return void res.json(user);
      case "empty_roles":
        return void res.json({ ...user, roles: [] });
    }
  });

  // ---- login + token-protected resource, for setup-step (multi-step) checks
  const DEMO_USER = { username: "demo", password: "demo-password" };
  const tokens = new Set<string>();
  app.post("/auth/login", (req, res) => {
    const { username, password } = req.body ?? {};
    if (username !== DEMO_USER.username || password !== DEMO_USER.password) {
      return void res.status(401).json({ error: "invalid credentials" });
    }
    const token = randomBytes(16).toString("hex");
    tokens.add(token);
    if (tokens.size > 1000) tokens.delete(tokens.values().next().value!);
    res.setHeader("x-session-id", randomBytes(8).toString("hex"));
    res.json({ access_token: token, token_type: "Bearer", expires_in: 300 });
  });
  app.get("/secure/users/42", (req, res) => {
    const m = /^Bearer (.+)$/.exec(req.get("authorization") ?? "");
    if (!m || !tokens.has(m[1]!)) return void res.status(401).json({ error: "unauthorized" });
    res.setHeader("x-ratelimit-remaining", "99");
    res.json(baseUser());
  });

  app.get("/users", (_req, res) => {
    res.json({ items: [baseUser(), { ...baseUser(), id: 43, name: "Sam Lee", email: "sam@example.com" }], total: 2 });
  });

  // ---- webhook receiver for demonstrating alerts
  app.post("/webhooks", (req, res) => {
    webhooks.unshift({
      receivedAt: new Date().toISOString(),
      headers: {
        event: req.get("x-readback-event"),
        delivery: req.get("x-readback-delivery"),
        signature: req.get("x-readback-signature"),
      },
      body: req.body,
    });
    webhooks.length = Math.min(webhooks.length, 50);
    res.status(204).end();
  });
  app.get("/webhooks", (_req, res) => res.json({ count: webhooks.length, webhooks }));
  app.delete("/webhooks", (_req, res) => {
    webhooks.length = 0;
    res.status(204).end();
  });

  return {
    app,
    setScenario: (s: Scenario) => {
      scenario = s;
    },
    webhooks,
    /** Cancel pending delays (lets tests shut down promptly). */
    clearTimers: () => {
      for (const t of pending) clearTimeout(t);
      pending.clear();
    },
  };
}
