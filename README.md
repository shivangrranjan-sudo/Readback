<h1><img src="docs/brand/readback-mark.svg" width="44" height="44" alt="" align="top"> Readback</h1>

**API contract monitoring and schema-regression detection.**

Uptime checks tell you an API answered. Readback tells you whether it still answered *correctly*.

Suppose an endpoint that used to return `{"id": 42, "name": "Alex"}` starts returning `{"id": 42, "fullName": "Alex"}`. It's still HTTP 200 and still "up", but every client reading `name` is now broken. Readback catches that:

```
check #2: FAILED  HTTP 200 in 3ms
  OpenAPI contract violated: $.name: required property missing
    ✗ $.name: required property missing
    Δ [breaking] $.name: property appears to have been renamed to $.fullName
  incident #1: open          → signed webhook "incident.opened"
```

![Monitors overview](docs/screenshots/overview.png)

## What it does

- **Validates live responses against OpenAPI 3.0/3.1.** Checks status codes, content types, required headers and JSON bodies (via ajv) and reports precise errors such as `$.user.email: required property missing`.
- **Detects schema drift without a spec.** It learns a structural baseline from healthy responses, including optional and nullable fields. It then flags removed, renamed and re-typed properties as breaking, and additions as non-breaking. A baseline only changes when someone explicitly accepts a change, and every version is kept.
- **Evaluates user-defined assertions** on the body (nested and wildcard paths), status, headers and latency. Each result reports expected vs actual.
- **Classifies failures** as timeout, network error, HTTP error, wrong content type, invalid JSON, contract violation, assertion failure, schema drift or latency anomaly. An HTTP 200 is never automatically "healthy".
- **Spots latency regressions per endpoint** using robust statistics (median/MAD) rather than one global threshold. Slow is reported as *degraded*, which is different from *down*.
- **Answers "is it me or them?"** Every check records where its time went (address lookup, connecting, secure handshake, waiting for the server, download). When a check can't reach an API, Readback asks two unrelated reference sites at the same moment. Every bad check gets a verdict: *your side* (your own connection is down or slow), *their side* (their server, DNS or response), or *unclear*, with the evidence. The verdict goes into alerts too.
- **Reads deprecation warnings nobody reads.** Many APIs announce shutdowns in `Deprecation` and `Sunset` response headers. Readback shows "Sunset in 43 days" on the monitor, notes it in the activity feed, and `lock verify --fail-on-sunset 30` can fail CI before the date.
- **Notices values changing meaning.** A field that keeps its shape but starts arriving `null` or empty (a list of results that is suddenly always `[]`) is reported as a value change. Only counts are stored, never the values.
- **Knows when it wasn't watching.** Uptime can only count checks that ran, so a laptop that slept all night shows "100%" over a day it watched for half of. Readback records every period no worker was running, shows it as a hatched band on the timeline, puts "watched 56%" next to uptime, warns when nothing is being checked right now, and flags incidents that overlap a blind spot.
- **Manages the incident lifecycle.** Thresholded open, one incident per ongoing problem, category changes, recovery and history, with deduplication guaranteed by the database.
- **Sends alerts** for incident open/resolve to Slack, Discord or any webhook. Generic webhooks are signed with HMAC; all are delivered through a transactional outbox, retried with backoff, and every attempt is logged.
- **Schedules checks in the background** with per-monitor intervals, jitter, bounded retries and no overlapping runs. It scales to multiple workers using PostgreSQL `SKIP LOCKED`.
- **Consumer-driven contracts.** A monitor can declare which fields its client reads. Those must be present, and changes elsewhere are informational rather than failures.
- **Compares OpenAPI versions before you deploy.** Each change is classified as breaking, warning or info from the client's perspective, it shows which monitors would break, and it can migrate the safe ones.
- **Checks APIs behind a login.** A setup step can log in, extract a token and call the endpoint with it; credentials are encrypted and tokens are never stored.
- **Fails the build before a breaking change ships.** A command-line tool compares two OpenAPI files, or checks a running API against its spec, and exits non-zero when the contract is broken. See [Contract checks in CI](#contract-checks-in-ci).
- **Lets you try a monitor before saving it.** "Test" runs the configuration once and shows the result without storing anything.
- **Monitors as code.** Export every monitor to YAML (secrets are never included), keep it in git, and import it elsewhere with a dry-run preview.
- **Updates the dashboard live** over Server-Sent Events, with polling as the fallback.
- **A dashboard built for scanning.** A fleet timeline puts every check of every monitor on one time axis, so failures with a shared cause line up. There is also a sidebar with live counts, a command palette (Ctrl/⌘ K), keyboard shortcuts, and light and dark themes. It is accessible: WCAG AA contrast, full keyboard use, and respect for reduced-motion settings.
- **Optional public status page** with per-service state and 30-day uptime. It exposes names and uptime only, never URLs or errors.
- **Supports maintenance windows.** Planned work is recorded but doesn't open incidents, send alerts or count against uptime.
- **Keeps long-term history cheaply.** Raw checks are retained for a configurable period, and hourly rollups (uptime, p50/p95 latency) are kept forever.
- **Is observable itself** through a Prometheus `/metrics` endpoint (scheduler lag, outbox backlog, check results and durations).
- **Optional AI incident analysis.** Summaries are structured and grounded in evidence: every fact cites check ids, unsupported claims are removed automatically, and "insufficient evidence" is an allowed answer. It is off by default, never sees response data, and comes with an evaluation harness.
- **Takes security seriously:**
  - connect-time SSRF protection (resistant to DNS rebinding),
  - AES-256-GCM credential encryption with key rotation,
  - log redaction,
  - no response bodies stored,
  - sign-in lockout after repeated wrong tokens, and a strict Content-Security-Policy,
  - secret scanning in pre-commit hooks and CI.

## Quick start (no database install needed)

Requires Node.js ≥ 22.18 (developed on 26).

```bash
npm install
cp .env.example .env
# Fill in API_TOKEN and CREDENTIALS_ENCRYPTION_KEYS (the file shows the one-liners
# that generate them). DATABASE_URL=pglite:./data/pglite uses an embedded Postgres.

npm run demo-api      # terminal 1: controllable demo API on :4000
npm run dev           # terminal 2: API + worker on :3000
npm run demo          # terminal 3: the 2-minute scripted walkthrough
```

The dashboard: run `cd web && npm install && npm run build` once, then open http://localhost:3000 and sign in with your `API_TOKEN`. While developing the UI, `cd web && npm run dev` serves it on :5173 with hot reload.

### With Docker (real PostgreSQL)

```bash
cp .env.example .env    # set API_TOKEN and CREDENTIALS_ENCRYPTION_KEYS
docker compose up --build
# API + dashboard: http://localhost:3000    demo API: http://localhost:4000
API_TOKEN=... DEMO_API_INTERNAL_URL=http://demo-api:4000 node scripts/demo.ts
```

Compose runs `postgres`, `api` (HTTP only), `worker` (scheduler and webhooks) and `demo-api`.

### Monitoring real APIs locally

A separate live-testing stack (`compose.live.yml`, dashboard on http://localhost:3080) monitors real, public APIs with its own database, settings and backups, and never touches the demo. See [docs/LOCAL-TESTING.md](docs/LOCAL-TESTING.md).

## The demo

`demo-api/` is a deliberately controllable API. You switch what it returns with `POST /__control/scenario {"scenario": "<name>"}`:

| Scenario | Behaviour | Detected as |
|---|---|---|
| `normal` | valid response | passed |
| `missing_field` | `email` removed | contract violation / drift: property removed |
| `wrong_type` | `id` returned as `"42"` | contract violation / drift: type changed |
| `renamed_field` | `name` becomes `fullName` | contract violation / drift: **property renamed** |
| `extra_field` | adds `nickname` | non-breaking drift (check passes) |
| `nullable_field` | `email: null` | drift: became nullable |
| `nested_change` | `address.city` becomes an object | drift: nested type change |
| `http_500`, `http_404` | errors | http error |
| `html_response` | HTML with 200 | unexpected content type |
| `invalid_json` | truncated JSON | invalid JSON |
| `slow` | 1.5 s delay | latency anomaly (degraded) once a baseline exists |
| `timeout` | hangs | timeout |

It also receives webhooks at `POST /webhooks` (view them at `GET /webhooks`), so you can see alerts without any external service.

| Incident with evidence | Schema drift review | Latency baseline |
|---|---|---|
| ![](docs/screenshots/incident.png) | ![](docs/screenshots/schema-drift.png) | ![](docs/screenshots/latency.png) |

| OpenAPI version comparison | Long-term history |
|---|---|
| ![](docs/screenshots/spec-compare.png) | ![](docs/screenshots/history.png) |

## Contract checks in CI

The same engine runs as a command-line tool, with no server or database:

```bash
# Would the new spec break existing clients? Exits 1 on a breaking change.
npm run cli -- diff openapi-old.yaml openapi-new.yaml

# Does the running API still match its spec?
npm run cli -- check --spec openapi.yaml --operation "GET /users/{id}" --url http://localhost:8080/users/1
```

Exit codes are `0` (contract holds), `1` (contract broken) and `2` (usage or I/O error), so either command can gate a pull request. Add `--format json` for machine-readable output and `--fail-on warning` to be stricter. Try it on the bundled specs: `npm run cli -- diff demo-api/openapi.yaml demo-api/openapi-v2.yaml`.

## Contract lockfile and verified types

Most APIs you call have no OpenAPI spec you can trust. For those, Readback keeps a **contract lockfile**: `readback.lock.json`, committed next to your code, records the response *shape* of every API your project depends on (field names, types, which fields are optional or nullable; never the values). CI re-calls each API and fails the build when the live shape stops matching, the way `package-lock.json` pins dependencies. TypeScript types are generated from the same file, so your code is typed against shapes that CI keeps checking.

```bash
# Record an API's shape from a few live responses (or import days of observations: lock pull)
npm run cli -- lock add "GitHub user" https://api.github.com/users/octocat --consume '$.login' --consume '$.public_repos'

# Generate types from the lockfile
npm run cli -- types                      # writes readback-types.ts

# In CI: fail on breaking changes, and on a stale types file
npm run cli -- lock verify
npm run cli -- types --check
```

```ts
import type { GithubUser } from "./readback-types.ts";
const user = (await res.json()) as GithubUser;   // optional and nullable fields are typed as observed
```

- **Only what you read counts.** With `--consume`, a change to a field your code doesn't use is reported but doesn't fail the build.
- **When an API changes on purpose,** `lock update <key>` records the new shape (extending the old one, so a field seen as `null` last week isn't forgotten) and prints exactly what changed; then `types` regenerates the types and the diff shows up in review.
- **Start from real history.** `lock pull --server <url>` imports the shapes a running Readback has already learned, with credentials replaced by `${ENV}` references.
- **The fields your code reads, found from the code.** `lock scan src --write` uses the TypeScript compiler to follow every property access through the generated types and records exactly those paths as the consumed fields; `lock scan --check` fails CI when they drift apart.
- **APIs behind a login** work too: `--login-url`, `--login-body` and `--use "Authorization: Bearer {body:$.token}"` run a login request first, with the password as an `${ENV}` reference.
- **Used on this repository.** [`examples/consumer`](examples/consumer) locks the four public APIs the live stack watches, and [a workflow](.github/workflows/contracts.yml) verifies them daily. See [docs/CI-CONTRACTS.md](docs/CI-CONTRACTS.md) to do the same in your project.
- **No secrets in the file.** Credentials must be written as environment references (`--header 'Authorization: Bearer ${GITHUB_TOKEN}'`); a lockfile containing a plain-text credential is refused on write and on read.

## Engineering decisions

Full write-ups are in [docs/DECISIONS.md](docs/DECISIONS.md) (D1–D28). In short:

- **OpenAPI is the primary contract** because it states intent explicitly. Inferred schemas are a fallback for the many APIs without accurate specs.
- **Inferred baselines learn, then freeze.**
  - They merge *N* samples (union of types, intersection of required keys), so optional and nullable fields aren't false positives.
  - After that they never update silently: drift is recorded, deduplicated by fingerprint, and becomes a new baseline version only when accepted.
  - Further false-positive controls: ignore-paths, additions are non-breaking, and renames are only reported when unambiguous.
- **Latency regressions** are judged against a robust z-score (median/MAD) with absolute and relative floors, and only after 20 samples. Anomalous samples are excluded from the baseline, so a sustained slowdown doesn't become "normal".
- **Incident deduplication** works in two layers. A row lock on the monitor serializes concurrent results, and a partial unique index (`one open incident per monitor`) enforces it in the database. Under 25 concurrent failing checks on real PostgreSQL, exactly one incident and one alert are created ([test/postgres.test.ts](test/postgres.test.ts)).
- **No Redis.** PostgreSQL is the queue (`FOR UPDATE SKIP LOCKED` plus leases). The alert outbox commits in the same transaction as the incident change, so alerts are never lost or phantom.
- **URL monitoring is secured** at socket connect time, not just at validation time. See [docs/SECURITY.md](docs/SECURITY.md).
- **Credentials are encrypted** with AES-256-GCM using an environment-held key ring. They are write-only through the API and never logged.

More docs: [Architecture](docs/ARCHITECTURE.md) · [API reference](docs/API.md) · [Security model](docs/SECURITY.md)

## Not implemented (deliberately)

The scope is kept tight: multi-tenancy/RBAC, integrations beyond webhooks, Slack and Discord, full JSONPath, Swagger 2.0, external `$ref`s, regex assertions (ReDoS risk), GraphQL/gRPC/WebSockets and APM/tracing are out of scope. See [docs/ROADMAP.md](docs/ROADMAP.md) for what comes next.

## Project layout

```
src/
  contract/      assertions, property paths, OpenAPI validation + version diff, schema inference/diff
  monitoring/    SSRF-safe HTTP client, check pipeline, latency baselines, check service
  drift/         versioned baselines and drift records
  maintenance/   retention + rollups, maintenance windows
  ai/            evidence builder, grounding validator, LLM analyzer
  incidents/     state machine + transactional application
  notifications/ outbox, channels, Slack/Discord/webhook formatting, dispatcher
  status/        public status page data
  cli/           command-line contract checks, the contract lockfile and the code scan
  security/      SSRF policy, credential encryption
  worker/        Postgres-backed scheduler
  http/          Express app, routes, live-update stream, rate limiting
  db/            pg / PGlite adapters, migrations runner
migrations/      SQL schema
demo-api/        controllable fixture API + example OpenAPI spec
web/             React dashboard (Vite)
test/            unit, network, integration and PostgreSQL concurrency tests
e2e/             browser tests (Playwright) against a seeded Readback
examples/        a consumer project using the contract lockfile (verified daily in CI)
scripts/         demo walkthrough, secret scanner, AI evaluation harness
```

## Testing

```bash
npm test                                   # 292 tests: unit, SSRF/network, CLI, end-to-end over HTTP (embedded Postgres)
TEST_DATABASE_URL=postgres://… npm test    # the same suite on real PostgreSQL, + 3 concurrency tests
npm run test:e2e                           # 10 browser tests (Playwright; build the dashboard first: cd web && npm run build)
npm run eval:ai -- --fake                  # validate the AI evaluation harness (no API calls)
npm run eval:ai -- --live                  # evaluate the real model (needs an API key; costs money)
npm run typecheck
npm run check-secrets
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs typecheck, tests, build and the browser tests. It also runs migrations, the full test suite and the demo against PostgreSQL 17, plus gitleaks, the built-in secret scan, `npm audit` and a Docker build.
