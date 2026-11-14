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

## D11. Retention: delete raw checks, keep hourly rollups

Raw checks are kept for `CHECK_RETENTION_DAYS` (default 30). Each hour is rolled up (counts by status, latency sum/min/max/p50/p95) and the rollup is kept forever. Deletion only removes rows whose hour already has a rollup, so even late-arriving data is never lost. It also never removes checks that serve as incident evidence. Deletion runs in batches under an advisory lock.

**Cost.** Exact percentiles can't be merged from aggregates. Daily p50/p95 are request-weighted means of the hourly values (avg and max are exact), and the history API documents this.

## D12. Maintenance windows record but don't judge

During a window, checks still run and are stored (`in_maintenance`), so you can see what the API did during the work. But they bypass incident evaluation, streak counters, baselines and uptime. The alternative, pausing monitors, loses that visibility and makes it easy to forget to resume. An incident that was already open stays open; it resolves on the first healthy check after the window ends.

## D13. Consumer-driven contracts downgrade rather than hide

A monitor's `consumedPaths` doesn't filter evidence. Changes outside the consumer's fields are still recorded, but as informational. That keeps the provider-wide picture available while making pass/fail reflect what this client actually depends on. Overlap is ancestor/descendant aware (removing `$.address` affects a consumer of `address.city`), and array indices are treated as wildcards.

## D14. Spec diffs are judged from the client's side

ContractPulse watches APIs from the consumer's point of view, so compatibility is asymmetric:
- for **responses**, anything new that a client might receive is breaking (a new enum value, a newly nullable field, a widened type), while narrowing is safe;
- for **requests**, a new required input is breaking.

Constructs that can't be judged structurally (`oneOf`/`anyOf` changes, format changes) are warnings, never silently "safe". Recursive schemas are handled by tracking `$ref` pairs along the current path.

## D15. Setup steps keep tokens out of storage

The login step's body and credentials are encrypted with their own AES-GCM purpose. Extracted tokens exist only in memory for the duration of one check, and error messages name the path or header, never the value. Logging in on every check costs one extra request, but avoids a token cache, which would be a new secret store with its own invalidation problems.

## D16. AI analysis is advisory, grounded and evaluated

- **The LLM never decides anything.** Incident state and contract validity are computed deterministically. It is only asked to *explain* sanitised evidence.
- **Data minimisation is enforced by the evidence builder, not the prompt.** The model receives structure only: kinds, statuses, latencies, paths and check ids.
- **Output is structured and checked deterministically before storage.** Every fact must cite real check ids. Facts mentioning paths or HTTP statuses that aren't in the evidence are removed and recorded as violations. "Insufficient evidence" is a first-class, correct answer.
- **Analyses are cached by evidence hash**, so repeated requests don't pay twice.
- **Quality is measured, not assumed.** `npm run eval:ai` seeds incidents from the demo scenarios and scores grounding, citation accuracy, coverage of key facts, and whether the model admits insufficient evidence where the cause can't be known.

## D10. What is deliberately not implemented

- **Multi-tenancy, users and RBAC.** A single bearer token protects the API.
- **Notification integrations beyond signed generic webhooks.** Slack and others can consume webhooks.
- **Full JSONPath.** A documented subset only.
- **Swagger 2.0 and external `$ref`s.** Resolving the latter means fetching URLs, which is an SSRF risk.
- **Regex assertions.** JavaScript regexes on untrusted input are a ReDoS risk.
- **gRPC, GraphQL and WebSockets; APM and tracing; status pages; billing.**
- **Table partitioning.** Retention deletes in batches (D11). At much higher volume, monthly partitions of `checks` would make retention a cheap `DROP PARTITION`.
- **Token caching for setup steps** (D15).
