# Architecture

Readback is a modular monolith: one codebase, deployable as an API process and one or more worker processes that share a PostgreSQL database. There is no message broker. Postgres is the queue (see [DECISIONS.md](DECISIONS.md#d3)).

```mermaid
flowchart LR
  UI[React dashboard] -->|REST + bearer token| API
  subgraph App[Readback process]
    API[HTTP API<br/>src/http] --> SVC[Services<br/>monitors / specs / drift / incidents]
    W[Worker<br/>src/worker/scheduler.ts] --> CS
    SVC --> CS[Check service<br/>src/monitoring/checkService.ts]
    CS --> CR[Check runner<br/>pure pipeline]
    CR --> HC[SSRF-safe HTTP client]
    CR --> CE[Contract engine<br/>assertions · OpenAPI · schema diff]
    CR --> LAT[Latency baselines]
    CS --> INC[Incident engine]
    INC --> OB[(Outbox)]
    W --> DISP[Webhook dispatcher]
  end
  HC -->|HTTP| EXT[(Monitored APIs)]
  DISP -->|signed POST| HOOK[(Webhook receivers)]
  SVC & CS & INC & W & DISP --> PG[(PostgreSQL)]
```

## Request path of a check

1. **Trigger.** A check starts either manually (`POST /api/monitors/:id/check`) or from the scheduler, which claims due monitors with `FOR UPDATE SKIP LOCKED`.
2. **Lease.** Every execution holds a lease on the monitor row (`lease_expires_at`). A second check of the same monitor is refused (HTTP 409 for manual checks; skipped by the scheduler). A crashed worker's lease expires on its own.
3. **Load inputs.** The service loads:
   - decrypted auth headers,
   - the compiled OpenAPI validator (cached by spec hash),
   - the active schema baseline,
   - up to 100 recent healthy latencies.
4. **Run** ([checkRunner.ts](../src/monitoring/checkRunner.ts)). This is a pure pipeline with no DB access. The first failing stage sets `failureKind`:

   | Stage | Failure kinds |
   |---|---|
   | Setup step, if configured (e.g. login → token) | `setup_failed` |
   | Request (+ retries for transient errors) | `timeout`, `network_error`, `blocked`, `response_too_large`, `redirect_error` |
   | Status vs expected codes | `http_error` |
   | Content type | `unexpected_content_type` |
   | JSON parse | `invalid_json` |
   | OpenAPI validation | `contract_violation` |
   | User assertions | `assertion_failed` |
   | Consumer contract (consumed fields present; others downgraded) | `contract_violation` |
   | Drift vs baseline (breaking only) | `schema_drift` |
   | Latency vs baseline | `latency_anomaly` → status **degraded** |

   Later stages still run where they can, so a stored check shows *all* contract issues, assertion results and schema changes, not just the first.

   The HTTP client also records **phase timings** (DNS, connect, TLS, server wait, download) and which phase a failure happened in.
5. **Diagnose** ([diagnosis.ts](../src/monitoring/diagnosis.ts)). For a bad check, still outside any transaction: if the API wasn't reached or was slow, ask the reference sites ([connectivity.ts](../src/monitoring/connectivity.ts), one shared result per 30 s), then apply the rules that give the "is it me or them?" verdict.
6. **Persist.** If a maintenance window is active, the check is stored with `in_maintenance = true` and steps after the insert are skipped (incidents, streaks, baselines, drift). Otherwise one transaction does all of the following, starting with `SELECT … FOR UPDATE` on the monitor:
   - inserts the check,
   - feeds the learning baseline or records drift,
   - applies the incident transition and writes outbox rows,
   - updates the streak counters and releases the lease.

   Network I/O never happens inside a transaction.
7. **Notify.** The worker's dispatcher delivers outbox rows to webhooks, with HMAC signatures, exponential backoff and a per-attempt log.

## Modules

| Path | Responsibility |
|---|---|
| `src/contract/path.ts` | Property-path syntax (`a.b`, `a[0]`, `a[*]`, `$`) and resolution |
| `src/contract/assertions.ts` | Assertion schema (zod) and pure evaluation |
| `src/contract/openapi.ts` | Spec parsing, 3.0→JSON Schema normalisation, ajv-based response validation |
| `src/contract/schemaInference.ts` | Structural schema inference, merge, diff, rename heuristic, fingerprints |
| `src/drift/baselineService.ts` | Versioned baselines, drift records, accept/reset |
| `src/monitoring/httpClient.ts` | Outbound HTTP with SSRF enforcement, size limits, redirects, decompression |
| `src/monitoring/checkRunner.ts` | Pure check pipeline and failure classification |
| `src/monitoring/checkService.ts` | Lease → run → transactional persistence |
| `src/monitoring/latency.ts` | Median/MAD baseline and anomaly decision |
| `src/incidents/transitions.ts` | Pure incident state machine |
| `src/incidents/incidentService.ts` | Applies transitions in the DB; incident queries |
| `src/notifications/*` | Outbox, channels, webhook dispatcher |
| `src/contract/specDiff.ts` | OpenAPI version comparison, classified by client impact |
| `src/contract/lockfile.ts`, `typegen.ts` | Contract lockfile format (incl. login steps, no-secrets rule) and TypeScript generation |
| `src/contract/usage.ts` | `lock scan`: the fields code reads, found with the TypeScript type checker |
| `src/contract/deprecation.ts` | Deprecation / Sunset / Link header parsing |
| `src/contract/valueStats.ts` | Value drift: per-path presence/null/empty counts and the comparison rule |
| `src/monitoring/setupStep.ts` | Login-style setup request and value extraction |
| `src/monitoring/connectivity.ts` | Reference-site check: is our own connection working? (cached, shared) |
| `src/monitoring/diagnosis.ts` | "Is it me or them?" rules: verdict from response, failed phase, reference check and typical phase times |
| `src/monitoring/coverage.ts` | Worker heartbeat, observation gaps, coverage and missed-check estimates |
| `src/maintenance/retention.ts` | Hourly rollups, retention deletes, long-term history |
| `src/maintenance/windows.ts` | Maintenance windows |
| `src/ai/*` | Evidence builder, analysis schema, grounding validator, Anthropic analyzer, storage |
| `src/lib/metrics.ts`, `src/http/metricsEndpoint.ts` | Prometheus metrics |
| `src/security/ssrf.ts` | Address policy and DNS-lookup enforcement |
| `src/security/secrets.ts` | AES-256-GCM key ring |
| `src/worker/scheduler.ts` | Heartbeat, claim loop, concurrency limit, graceful shutdown |
| `src/http/*` | Express app, auth, validation, routes |
| `src/db/*` | Driver adapters (pg / PGlite) and migrations |
| `demo-api/` | Controllable fixture API and webhook receiver |
| `web/` | React dashboard |

## Data model

```mermaid
erDiagram
  openapi_specs ||--o{ monitors : "validates"
  monitors ||--o{ checks : has
  monitors ||--o{ schema_baselines : "versions"
  schema_baselines ||--o{ schema_drifts : "diffed against"
  monitors ||--o{ incidents : has
  incidents ||--o{ incident_events : timeline
  incidents ||--o{ notifications : outbox
  notification_channels ||--o{ notifications : "delivered to"
  notifications ||--o{ notification_attempts : log
  monitors ||--o{ check_rollups : "hourly aggregates"
  monitors ||--o{ maintenance_windows : "silenced by"
  incidents ||--o{ incident_analyses : "AI (advisory)"
```

Four small tables sit outside this diagram: `observer_heartbeat` (one row every worker refreshes) and `observation_gaps` (periods no worker was running), see D23; `deprecation_notices` (each distinct Deprecation/Sunset announcement) and `value_drifts` (fields that started arriving null or empty), see D27. Checks also store `timings`, `diagnosis` and `value_stats` (counts only).

The worker also runs **retention** hourly: it rolls up completed hours, then deletes raw checks older than the retention period whose hour is rolled up and that aren't incident evidence.

Constraints that carry correctness guarantees:

| Constraint | Guarantee |
|---|---|
| `incidents_one_open_per_monitor` (partial unique on `monitor_id WHERE status='open'`) | At most one open incident per monitor |
| `schema_baselines_current_idx` (partial unique) | At most one learning/active baseline per monitor |
| `schema_drifts UNIQUE (baseline_id, fingerprint)` | A repeated change bumps `occurrences` instead of creating rows |
| `notifications UNIQUE (channel_id, incident_id, event)` | One alert per transition per channel |
| `CHECK` constraints on enums, ranges and paired columns | E.g. auth meta ⇔ ciphertext, OpenAPI target fields all-or-none |

## Processes

- `npm run dev` / `node dist/src/index.js` starts the API. It also runs the worker unless `RUN_WORKER=false`.
- `npm run worker` starts the worker only. You can run as many as you like; `SKIP LOCKED` keeps them from colliding.
- `npm run demo-api` starts the fixture.
