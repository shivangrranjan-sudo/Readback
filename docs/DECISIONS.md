# Design decisions and trade-offs

Each entry records what was chosen, why, and what it costs.

<a id="d1"></a>
## D1. OpenAPI is the primary contract; inferred schemas are the fallback

**Choice.** If a monitor references an OpenAPI operation, live responses are validated against it: status, content type, required headers and the JSON body. Without a spec, Readback *infers* a baseline from observed responses.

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

Readback watches APIs from the consumer's point of view, so compatibility is asymmetric:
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

## D17. The CI tool reuses the monitoring engine

`readback diff` and `readback check` call the same spec-diff and check-runner code as the server, in one process with no database. A second implementation would drift from the first, and the value of a CI gate is that it judges exactly as production monitoring does. The CLI is a pure function of `(argv, io)` with a thin executable wrapper, so it is tested without spawning processes (plus one test that does, to pin the exit codes CI sees).

The server blocks private addresses (SSRF). The CLI allow-lists the one host the user typed, because the person choosing the URL is the person running the command, and CI targets are usually `localhost`.

## D18. Live updates by watching high-water marks, not an event bus

Checks run in the worker, which may be another process or machine, so an in-memory event bus in the API would miss them. Postgres `LISTEN/NOTIFY` would work but needs a dedicated connection per API process and isn't available on the embedded test database.

Instead one cheap query every two seconds reads a few high-water marks (newest check id, newest incident event, last monitor edit, …) and emits a `change` event when they move. It costs the same for 1 or 100 browsers, runs only while someone is listening, and works with any number of processes. Events carry no data, so the stream exposes nothing new; the browser re-fetches through the authenticated API. Polling remains as the fallback, slowed to 30 s while the stream is healthy.

## D19. The public status page exposes the minimum

It is for the people who use the monitored APIs, not for operators, and anyone can read it. So it is off by default, shows only enabled monitors, and returns names, a coarse state, uptime and our own fixed incident titles. Uptime combines hourly rollups with raw checks for hours not rolled up yet, each hour counted exactly once, so it is correct from the first check and after retention has deleted raw rows.

## D20. Hardening found in review

- **Leases cover the worst case.** A check may take every attempt, plus the login request, plus backoff sleeps. The lease formula is defined once and used by both the manual and scheduled paths, so a slow check can't be started twice.
- **The worker's three jobs are independent.** Claiming checks, delivering alerts and retention used to run in sequence, so a slow webhook or a large cleanup delayed checks. Now only claiming is awaited; the others run in the background, one run at a time each.
- **An interval change takes effect immediately:** the next run is never later than one new interval from now.
- **Dropped database connections are survived.** The pool's idle-client errors are logged instead of crashing the process, stray promise rejections are logged, and shutdown has a hard deadline and closes idle keep-alive connections.
- **AI evidence takes both ends of a long incident** (the first checks and the most recent), not just the earliest.

## D21. The dashboard's design system

- **Colour only carries meaning.** The interface is monochrome; green, amber and red are reserved for status, and one ink-blue for links, focus and selection. When almost nothing is coloured, a failure is impossible to miss.
- **Design tokens.** Every colour, radius and shadow is a CSS variable, so dark mode is the same CSS with a second set of values. A tiny script applies the saved theme before first paint, so there is no flash. It is a separate file because the CSP forbids inline scripts.
- **Bundled fonts and icons.** IBM Plex comes from `@fontsource` and the icons from `lucide-react`; both are bundled because the CSP only allows our own origin. No component library, CSS framework or charting library is used: the UI is small enough that plain CSS on tokens and hand-drawn SVG keep the bundle small and every behaviour explainable.
- **One time axis for the whole fleet.** Per-monitor charts can't show that several APIs failed in the same minute. The fleet timeline (`GET /api/timeline`) can, and that usually points at a shared cause.
- **Scanning over reading.** The Monitors page defaults to dense rows sorted problems-first, with cards as an option. Its headline is a sentence ("1 monitor is failing") rather than a set of big-number tiles.
- **Shared in-flight requests instead of a data library.** Several components reload the same endpoint when a live update arrives. `api()` hands identical in-flight GETs the same promise, which solves that without adding React Query or SWR.

## D22. A contract lockfile, and types derived from it

Monitoring tells you an API changed; it doesn't tell your code. Hand-written types for a third-party API describe what its documentation promised, and nothing checks them afterwards. The lockfile closes that loop: the observed shape is committed, CI re-checks it against the live API (`lock verify`), and types are generated from it (`types`, with `--check` failing on a stale file). Every link in the chain is verified, so the types stay true.

- **Same engine, same verdicts.** The lockfile stores the inferred schema the monitor already uses, and `verify` runs the monitor's check runner against it. "Breaking" means exactly what it means on the dashboard, consumer paths included.
- **Deterministic output.** Sorted keys, no timestamps, and `update` leaves the file untouched when the shape didn't change, so the file only changes when an API did, and the diff names the field. Leaf schemas stay on one line and long lists get one item per line, to keep those diffs readable.
- **A field only ever seen as `null` has no known type.** GitHub's `bio` is `null` for a user who never wrote one. Typing it `null` would be wrong, and calling its first real value a breaking change would be a false alarm. So it is `unknown` in the types, and a value appearing there is a compatible change, in the monitor as well as in CI. A field with a known type turning `null` is still breaking.
- **`update` extends by default.** It merges new observations into the old shape rather than replacing it, so variation seen earlier (a field that is sometimes `null`) isn't forgotten because today's samples lacked it. `--fresh` replaces.
- **No credentials in a committed file.** Credential headers and query parameters must be `${ENV}` references, enforced on read as well as write, and `lock pull` rewrites them that way.
- **Repo content doesn't choose where secrets go.** `lock add` may call the host typed on the command line (as `check` does, D17). `verify` and `update` read URLs from a file a pull request can edit, so private and loopback addresses stay blocked unless `--allow-host` names them. That stops a PR from aiming CI's secrets at an internal address such as a cloud metadata endpoint. A PR can still change where a public request goes, so lockfile changes deserve the same review as code (GitHub doesn't give secrets to fork PRs).
- **Not reproduced yet:** monitors with a login step (`setupStep`) are skipped by `lock pull`.

## D10. What is deliberately not implemented

- **Multi-tenancy, users and RBAC.** A single bearer token protects the API.
- **Notification integrations beyond webhooks, Slack and Discord**, and per-monitor alert routing.
- **Full JSONPath.** A documented subset only.
- **Swagger 2.0 and external `$ref`s.** Resolving the latter means fetching URLs, which is an SSRF risk.
- **Regex assertions.** JavaScript regexes on untrusted input are a ReDoS risk.
- **gRPC, GraphQL and WebSockets; APM and tracing; billing.**
- **Table partitioning.** Retention deletes in batches (D11). At much higher volume, monthly partitions of `checks` would make retention a cheap `DROP PARTITION`.
- **Token caching for setup steps** (D15).
