# Design decisions and trade-offs

Each entry records what was chosen, why, and what it costs.

<a id="d1"></a>
## D1. OpenAPI is the primary contract; inferred schemas are the fallback

**Choice.** If a monitor references an OpenAPI operation, live responses are validated against it: status, content type, required headers and the JSON body. Without a spec, ContractPulse *infers* a baseline from observed responses.

**Why.** A spec is an explicit, reviewable statement of intent. An inferred schema only records what the API happened to do. Inference is still valuable, because most third-party APIs don't publish accurate specs. But it has to be treated as a heuristic, with a human able to accept changes.

**Cost.** Two contract mechanisms to maintain. They can run together: OpenAPI catches violations of the declared contract, and drift catches undocumented changes.

## D2. Inferred baselines learn, then freeze, and change only by explicit acceptance

**Choice.**
- A baseline merges the first *N* healthy responses (default 5). Merging takes the union of types and the intersection of required keys, so optional and nullable fields are learned rather than flagged.
- After that the baseline is **frozen**.
- Each later response is diffed against it, and identical change sets are deduplicated by fingerprint.
- Accepting a drift creates a new baseline *version* and marks the old one superseded.

**Why.** "Silently update the baseline after every observation" would make the tool blind to exactly the regressions it exists to catch. Versioning keeps every contract change traceable: which check first showed it, and who accepted it and when.

**False-positive controls:**
- learning across several samples,
- optional and nullable handling,
- union types,
- treating only-empty arrays as unknown,
- `schemaIgnorePaths` for volatile subtrees,
- additions are non-breaking (recorded, but the check passes),
- an unambiguous-only rename heuristic.

**Cost.** Accepting a type change *widens* the type (old ∪ new) rather than replacing it. That is conservative: the baseline won't flap if the API sometimes returns the old shape. But it also means the old shape isn't flagged afterwards. "Reset baseline" relearns from scratch when a clean break is wanted.

<a id="d3"></a>
## D3. PostgreSQL as the job queue (no Redis/BullMQ)

**Choice.**
- The scheduler claims due monitors with `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)`.
- Claiming sets a lease and the next run time (with ±5% jitter).
- The webhook outbox uses the same pattern.

**Why.** This workload is one row per monitor, run every *N* seconds. Postgres already gives atomic claiming, multi-worker safety, crash recovery (leases expire) and durability. A broker would add a second source of truth to keep consistent and another service to deploy and secure. With an outbox in the *same database* as incidents, "incident opened" and "alert owed" commit atomically. Achieving that with Redis would need a two-phase dance.

**Cost.** Polling latency (default 1s) and DB load that grows with poll frequency × workers. At thousands of monitors per second this would warrant a dedicated queue; the scheduler is isolated in one module so swapping it is localized.

## D4. Incident dedup: row lock plus partial unique index

**Choice.** Check results for a monitor are applied inside a transaction that first takes `SELECT … FOR UPDATE` on the monitor row. That serializes the streak counters and incident state. As a second line of defence, a partial unique index allows only one `open` incident per monitor. The insert uses `ON CONFLICT DO NOTHING` and falls back to "continue".

**Thresholds.**
- `failureThreshold` consecutive failures open an incident.
- `recoveryThreshold` consecutive passes resolve it.
- Latency anomalies need at least 3 in a row.
- A change of failure type within an open incident is recorded as a `category_changed` event, not a new incident.

## D5. Robust latency baselines (median / MAD)

**Choice.** The baseline is the median and MAD of up to the last 100 *passed* checks since `latency_baseline_since`. A check is anomalous when the robust z-score is above 3.5 **and** it is ≥100 ms **and** ≥1.5× slower than the median. Nothing is flagged before 20 samples.

**Why.** Latency is skewed and spiky. Mean/stddev get dragged by outliers; median/MAD don't. The absolute and relative floors stop very stable endpoints from alerting on trivial wobble.

**Degraded samples are excluded from the baseline.** Otherwise a sustained regression would gradually become "normal" and its incident would auto-resolve. If a slowdown is intentional, `POST /monitors/:id/latency/reset` starts a fresh window. EWMA was considered: it adapts faster but is exactly what we *don't* want here.

## D6. Checks store structure, not response bodies

Checks keep the inferred *shape* of the body, assertion results (with bounded "actual" values the user explicitly asked about) and validation messages, but never raw bodies. Responses can contain personal data or tokens, and the brief explicitly forbids sending bodies to an LLM. Not storing them makes that guarantee structural.

## D7. A hand-rolled HTTP client instead of `fetch`

Monitor checks use `node:http`/`https` directly. This is required for:
- SSRF enforcement in the socket's DNS `lookup`, which `fetch` doesn't expose;
- size limits applied *after* decompression;
- manual per-hop redirect validation;
- TTFB timing.

## D8. TypeScript via Node's native type stripping

`.ts` files run directly (`node src/index.ts`) with no ts-node or bundler. `tsc` does type-checking and emits `dist/` for the Docker image. The cost is that only "erasable" syntax is allowed (no `enum`, no parameter properties), which `erasableSyntaxOnly` enforces.

## D9. PGlite for tests

The tests run against PGlite, which is real Postgres compiled to WASM, in-process. So they exercise real constraints, partial indexes, `SKIP LOCKED` and transactions without Docker. CI *also* runs migrations and the end-to-end demo against a real PostgreSQL 17 service container. PGlite is single-connection, so true parallel-writer races can't be reproduced in unit tests. That is one reason the dedup guarantee lives in a database constraint rather than only in application code.

## D10. What is deliberately not implemented

- **Multi-tenancy, users and RBAC.** A single bearer token protects the API.
- **Notification integrations beyond signed generic webhooks.** Slack and others can consume webhooks.
- **Full JSONPath.** A documented subset only.
- **Swagger 2.0 and external `$ref`s.** Resolving the latter means fetching URLs, which is an SSRF risk.
- **Regex assertions.** JavaScript regexes on untrusted input are a ReDoS risk.
- **gRPC, GraphQL and WebSockets; APM and tracing; status pages; billing.**
- **Data retention jobs.** Old checks accumulate. A time-based delete or partitioning would be the next step.
