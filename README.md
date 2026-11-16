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

Readback watches the APIs your software depends on and tells you, in plain words, when one of them changes or breaks.

### It catches changes that an uptime check misses

- **Checks live responses against your OpenAPI spec** (3.0 and 3.1): status codes, content types, required headers and the JSON body. Errors are specific, like `$.user.email: required property missing`.
- **Spots schema drift without a spec.** Readback learns what a healthy response looks like, including which fields are optional or nullable. Removed, renamed and re-typed fields are flagged as breaking; new fields are non-breaking. The "normal" shape only changes when you accept a change, and every version is kept.
- **Follows only what your code reads.** A monitor can list the fields your client uses. Those must be present, and changes anywhere else are shown as information rather than failures.
- **Notices values changing meaning.** A field that keeps its type but starts arriving `null` or empty (say, a results list that is suddenly always `[]`) is reported as a value change. Only counts are stored, never the values.
- **Reads deprecation warnings nobody reads.** Many APIs announce shutdowns in `Deprecation` and `Sunset` headers. Readback shows "Sunset in 43 days" on the monitor and in the activity feed, and `lock verify --fail-on-sunset 30` can fail your build before the date.
- **Compares OpenAPI versions before you deploy.** Each change is labelled breaking, warning or info from your client's point of view. It shows which monitors would break and can migrate the safe ones.
- **Fails the build before a breaking change ships.** A command-line tool compares two specs, or checks a running API against its spec, and exits non-zero when the contract is broken. See [Contract checks in CI](#contract-checks-in-ci).
- **Lets you write your own assertions** on the body (nested and wildcard paths), status, headers and latency. Each result shows what was expected and what arrived.

### It tells you what went wrong, and whose side it's on

- **Sorts every failure into a clear kind:** timeout, network error, HTTP error, wrong content type, invalid JSON, contract violation, failed assertion, schema drift or latency anomaly. An HTTP 200 is never assumed to be healthy.
- **Answers "is it me or them?"** Every check records where its time went (address lookup, connecting, secure handshake, waiting for the server, download). When a check goes wrong, Readback also asks two unrelated reference sites at the same moment. The verdict is *your side* (your own connection), *their side* (their server, DNS or response) or *unclear*, with the evidence and how strong it is. It appears in alerts too.
- **Spots slowdowns per endpoint.** Each endpoint is compared with its own normal speed (median and MAD) instead of one global threshold. Slow is reported as *degraded*, which is different from *down*.
- **Knows when it wasn't watching.** Uptime can only count checks that ran, so a laptop that slept all night would show "100%". Readback records every period when nothing was checking, draws it as a hatched band on the timeline, shows "watched 56%" next to uptime, and flags incidents that overlap a blind spot.

### It keeps you informed

- **Manages incidents for you:** one incident per ongoing problem, opened after a threshold, with category changes, recovery and full history.
- **Sends alerts** to Slack, Discord or any webhook when an incident opens or resolves. Webhooks are signed (HMAC), and every delivery is retried with backoff and logged.
- **Updates the dashboard live** (Server-Sent Events, with polling as a fallback).
- **A dashboard built for scanning.** A fleet timeline puts every check of every monitor on one time axis, so failures with a shared cause line up. Also: live counts in a sidebar, a command palette (Ctrl/⌘ K), keyboard shortcuts, and light and dark themes. It meets WCAG AA contrast, works fully by keyboard and respects reduced-motion settings.
- **Optional public status page** with per-service state and 30-day uptime. It shows names and uptime only, never URLs or errors.
- **Maintenance windows.** Planned work is recorded but doesn't open incidents, send alerts or count against uptime.

### It's easy to set up and run

- **Try a monitor before saving it.** "Test" runs the configuration once and shows the result without storing anything.
- **Checks APIs behind a login.** A setup step can log in, pull out a token and call the endpoint with it. Credentials are encrypted and tokens are never stored.
- **Monitors as code.** Export every monitor to YAML (secrets are never included), keep it in git, and import it elsewhere with a dry-run preview.
- **Runs checks in the background** with per-monitor intervals, jitter, bounded retries and no overlapping runs. It scales to several workers using PostgreSQL `SKIP LOCKED`.
- **Keeps long-term history cheaply.** Raw checks are kept for a configurable period; hourly rollups (uptime, p50 and p95 latency) are kept forever.
- **Is observable itself** through a Prometheus `/metrics` endpoint (scheduler lag, outbox backlog, check results and durations).

### It's built to be safe

- Connect-time SSRF protection (resistant to DNS rebinding).
- AES-256-GCM credential encryption with key rotation.
- Log redaction, and no response bodies stored.
- Sign-in lockout after repeated wrong tokens, and a strict Content-Security-Policy.
- Secret scanning in pre-commit hooks and CI.
- **Optional AI incident analysis**, off by default. It never sees response data, every fact cites check ids, unsupported claims are removed automatically, and "insufficient evidence" is an allowed answer. It comes with an evaluation harness.

## Words used in this README

- **Monitor:** one API endpoint that Readback checks on a schedule.
- **Contract:** what the API promises to return (its status codes and the shape of its JSON).
- **Baseline:** the response shape Readback learned from healthy checks.
- **Drift:** the live response no longer matches the contract or baseline.
- **Incident:** a run of bad checks, grouped into one problem with a start and an end.

## Quick start

This runs everything on your own computer with a small built-in database, so there is nothing else to install. You need **Node.js 22.18 or newer** (developed on 26). Check with `node --version`.

### 1. Install and configure

```bash
npm install
cp .env.example .env        # on Windows PowerShell: copy .env.example .env
```

Open the new `.env` file and replace two placeholder values. Both can be generated with one command:

| Setting | What it is | Generate it with |
|---|---|---|
| `API_TOKEN` | The password you will type to sign in to the dashboard | `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` |
| `CREDENTIALS_ENCRYPTION_KEYS` | A key that encrypts any API credentials you save | `node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64'))"` |

Paste each command's output after the `=` in `.env`. Leave `DATABASE_URL=pglite:./data/pglite` as it is; that is the built-in database. `.env` is ignored by git, so your secrets stay local.

### 2. Build the dashboard (once)

```bash
cd web
npm install
npm run build
cd ..
```

### 3. Start it

Open three terminals in the project folder and run one command in each:

```bash
npm run demo-api      # terminal 1: a practice API on http://localhost:4000 that you can break on purpose
npm run dev           # terminal 2: Readback itself (server and worker) on http://localhost:3000
npm run demo          # terminal 3: a 2-minute scripted walkthrough (optional)
```

Now open **http://localhost:3000** and sign in with your `API_TOKEN`. If you ran the walkthrough, you will see monitors, an incident and a schema change to review.

### If something doesn't work

- **The page at localhost:3000 doesn't show the dashboard:** step 2 was skipped. Run it, then refresh.
- **The dashboard rejects your token:** the token you typed differs from `API_TOKEN` in `.env`. Restart `npm run dev` after editing `.env`.
- **"Port already in use":** another program is using 3000 or 4000. Stop it, or change `PORT` in `.env`.
- **Working on the dashboard itself:** `cd web && npm run dev` serves it on http://localhost:5173 with hot reload.

### With Docker (real PostgreSQL)

Use this if you'd rather run the full setup, with a real PostgreSQL database, in containers.

```bash
cp .env.example .env    # then set API_TOKEN and CREDENTIALS_ENCRYPTION_KEYS as above
docker compose up --build
```

- Readback and its dashboard: http://localhost:3000
- Practice API: http://localhost:4000
- To run the walkthrough against it: `API_TOKEN=... DEMO_API_INTERNAL_URL=http://demo-api:4000 node scripts/demo.ts`

Compose starts four containers: `postgres`, `api` (HTTP only), `worker` (scheduler and webhooks) and `demo-api`.

### Watching real APIs on your own machine

A separate setup (`compose.live.yml`, dashboard on http://localhost:3080) monitors real, public APIs. It has its own database, settings and backups and never touches the demo. See [docs/LOCAL-TESTING.md](docs/LOCAL-TESTING.md).

## The demo

`demo-api/` is a practice API that you can break on purpose, so you can watch Readback catch each kind of problem. To change what it returns, send `POST /__control/scenario {"scenario": "<name>"}` (for example `renamed_field`). These are the scenarios:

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

It also receives alerts at `POST /webhooks` (see them at `GET /webhooks`), so you can see notifications without Slack or any other service.

A few screens from the demo:

| Incident with evidence | Schema drift review | Latency baseline |
|---|---|---|
| ![](docs/screenshots/incident.png) | ![](docs/screenshots/schema-drift.png) | ![](docs/screenshots/latency.png) |

| OpenAPI version comparison | Long-term history |
|---|---|
| ![](docs/screenshots/spec-compare.png) | ![](docs/screenshots/history.png) |

## Contract checks in CI

The same checks also run as a command-line tool, with no server or database. That makes it easy to stop a pull request that would break an API contract:

```bash
# Would the new spec break existing clients? Exits 1 on a breaking change.
npm run cli -- diff openapi-old.yaml openapi-new.yaml

# Does the running API still match its spec?
npm run cli -- check --spec openapi.yaml --operation "GET /users/{id}" --url http://localhost:8080/users/1
```

Both commands finish with an exit code your CI understands: `0` means the contract holds, `1` means it is broken, and `2` means the command was used wrongly or a file couldn't be read. Add `--format json` for machine-readable output, or `--fail-on warning` to be stricter.

To see it work, compare the two bundled specs: `npm run cli -- diff demo-api/openapi.yaml demo-api/openapi-v2.yaml`.

## Contract lockfile and verified types

Most APIs you call don't come with an OpenAPI spec you can trust. For those, Readback keeps a **contract lockfile**, in the same spirit as `package-lock.json`:

- `readback.lock.json` sits next to your code and records the *shape* of each API's response: field names, types, and which fields are optional or nullable. It never stores the values.
- CI calls each API again and fails the build if the live shape no longer matches.
- TypeScript types are generated from the same file, so your code is typed against shapes that CI keeps checking.

Try it:

```bash
# 1. Record an API's shape from a few live responses (or import what Readback already learned: lock pull)
npm run cli -- lock add "GitHub user" https://api.github.com/users/octocat --consume '$.login' --consume '$.public_repos'

# 2. Generate TypeScript types from the lockfile
npm run cli -- types                      # writes readback-types.ts

# 3. In CI: fail on breaking changes, and on a types file that is out of date
npm run cli -- lock verify
npm run cli -- types --check
```

Then use the generated types in your code:

```ts
import type { GithubUser } from "./readback-types.ts";
const user = (await res.json()) as GithubUser;   // optional and nullable fields are typed as observed
```

Good to know:

- **Only what you read counts.** With `--consume`, a change to a field your code doesn't use is reported but doesn't fail the build.
- **When an API changes on purpose,** run `lock update <key>`. It records the new shape (keeping what it saw before, so a field that was `null` last week isn't forgotten) and prints exactly what changed. Then `types` regenerates the types, and the difference shows up in code review.
- **Start from real history.** `lock pull --server <url>` imports the shapes a running Readback has already learned. Credentials are replaced by `${ENV}` references.
- **Let your code say which fields it reads.** `lock scan src --write` uses the TypeScript compiler to find every field your code actually accesses and records them as the consumed fields. `lock scan --check` fails CI when the two stop matching.
- **APIs behind a login** work too. `--login-url`, `--login-body` and `--use "Authorization: Bearer {body:$.token}"` make a login request first and use the token it returns. Write the password as an `${ENV}` reference.
- **A working example is in this repository.** [`examples/consumer`](examples/consumer) locks four public APIs, and [a workflow](.github/workflows/contracts.yml) verifies them every day. [docs/CI-CONTRACTS.md](docs/CI-CONTRACTS.md) shows how to do the same in your project.
- **No secrets in the file.** Write credentials as environment references (`--header 'Authorization: Bearer ${GITHUB_TOKEN}'`). A lockfile that contains a plain-text credential is refused, both when writing and when reading.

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
