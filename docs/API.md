# REST API

All `/api/*` endpoints require `Authorization: Bearer <API_TOKEN>`. Bodies are JSON. Errors have the shape:

```json
{ "error": { "code": "invalid_request", "message": "Request validation failed",
             "details": [{ "path": "assertions.0.path", "message": "Invalid property path …" }] } }
```

| Code | Meaning |
|---|---|
| 400 | Validation failed, or the destination was blocked by the SSRF policy |
| 401 | Missing or invalid token |
| 404 | Not found |
| 409 | Conflict (check already running, drift already accepted, spec in use) |
| 422 | A monitor import had problems; the body lists them and nothing was changed |
| 429 | Too many wrong tokens from this address; retry after the `Retry-After` seconds |

Unauthenticated: `GET /health` (liveness), `GET /ready` (database reachable) and, when enabled, `GET /public/status`.

## Monitors

| Method | Path | Description |
|---|---|---|
| GET | `/api/dashboard` | Per-monitor summary: last status, last 30 results and their latencies, open incident, drift count, next run, checks and uptime over the last 24 h, plus `coverage24h` (% of the last 24 h Readback was running) and `missedChecks24h` |
| GET | `/api/timeline?minutes=60` | Every check of every monitor in the last 5–1440 minutes, oldest first (at most 5,000; `truncated` says when the cap was hit), and the observation `gaps` in that window |
| GET | `/api/activity?limit=25` | Newest-first feed: incidents opened/resolved/re-categorised, schema drift first seen, alerts delivered/failed, maintenance started, monitors created, `observer.gap` (Readback wasn't running; `detail` = seconds), `deprecation.announced` (`detail` = sunset date, `title` = provider link) and `value_drift.detected` (`title` = path, `detail` = kind) |
| GET | `/api/coverage?hours=24` | Was Readback watching? See [Observation coverage](#observation-coverage) |
| GET | `/api/monitors` | List monitors |
| POST | `/api/monitors` | Create (see body below) |
| GET | `/api/monitors/:id` | Monitor + current baseline summary |
| PATCH | `/api/monitors/:id` | Partial update (any create field) |
| DELETE | `/api/monitors/:id` | Delete with all history |
| POST | `/api/monitors/test` | Run a configuration once **without saving anything** → `{ result }` (see below) |
| GET | `/api/monitors/export?format=yaml\|json` | Every monitor's configuration, without secrets |
| POST | `/api/monitors/import` | `{ document, dryRun? }` → create or update monitors by name |
| GET | `/api/events` | Live updates as Server-Sent Events |
| POST | `/api/monitors/:id/check` | Run a check now → `{ check, incident }` |
| GET | `/api/monitors/:id/checks?limit=&before=&status=` | Check history (cursor pagination by id) |
| GET | `/api/checks/:checkId` | Full check detail |
| GET | `/api/monitors/:id/latency?points=` | Latency series + robust baseline + threshold |
| POST | `/api/monitors/:id/latency/reset` | Start a new latency baseline window |
| GET | `/api/monitors/:id/history?days=30&resolution=day\|hour` | Long-term uptime and latency from hourly rollups (kept beyond raw-check retention) |

### Create body

Only `name` and `url` are required. Defaults are shown.

```jsonc
{
  "name": "Get user",
  "url": "https://api.example.com/users/42",
  "method": "GET",                       // GET HEAD POST PUT PATCH DELETE OPTIONS
  "headers": { "accept-language": "en" },// non-secret only; credential-like names are rejected
  "body": null,                          // string, or JSON value (sent as application/json)
  "auth": { "type": "bearer", "token": "…" },
     // or {"type":"header","headerName":"X-Api-Key","value":"…"} | {"type":"basic","username":"…","password":"…"}
     // write-only: responses show {"type":"bearer","configured":true}
  "assertions": [],                      // see below
  "expectedStatusCodes": null,           // null = any 2xx
  "openapi": { "specId": 1, "method": "GET", "path": "/users/{id}" },   // or null
  "driftDetection": true,
  "baselineSamples": 5,                  // healthy responses merged before the baseline freezes
  "schemaIgnorePaths": ["meta", "items[*].updatedAt"],
  "consumedPaths": [],                   // consumer-driven contract: fields your client reads (see below)
  "setupStep": null,                     // optional login step (see below)
  "intervalSeconds": 300,                // 10 – 86400
  "timeoutMs": 10000,                    // 100 – 60000
  "followRedirects": false,
  "maxRetries": 1,                       // retries for timeouts / network errors / 429 / 502-504
  "failureThreshold": 1,                 // consecutive failures to open an incident
  "recoveryThreshold": 1,                // consecutive passes to resolve it
  "enabled": true
}
```

### Assertions

Path syntax: `a.b`, `a[0].b`, `a[*].b` (every element), `$` (root). A wildcard assertion passes only if **every** element passes and at least one exists.

| Target | Operators | `expected` |
|---|---|---|
| `body` (default) | `exists`, `notExists` | none |
| | `type` | `string` `number` `integer` `boolean` `object` `array` `null` |
| | `equals`, `notEquals` | string / number / boolean / null |
| | `oneOf` | array of scalars |
| | `gt` `gte` `lt` `lte` | number |
| | `minLength` `maxLength` | integer (string or array length) |
| `status` | `equals`, `oneOf` | status code(s) |
| `header` (`name` required) | `exists`, `equals`, `contains` | string |
| `latency` | `lt`, `lte` | milliseconds |

```json
[
  { "path": "id", "operator": "type", "expected": "integer" },
  { "path": "items[*].price", "operator": "gte", "expected": 0 },
  { "target": "header", "name": "cache-control", "operator": "contains", "expected": "max-age" },
  { "target": "latency", "operator": "lt", "expected": 800 }
]
```

Each result reports `expected`, `actual`, `passed` and a message, e.g. `$.user.email: required property missing`.

### Consumer-driven contracts (`consumedPaths`)

List the response fields your client actually reads, e.g. `["id", "email", "items[*].price"]`. When the list is set:

- Each consumed field **must be present**. A missing one fails the check as `contract_violation` (`$.email: field used by this consumer is missing`).
- Schema drift and OpenAPI body violations that don't touch a consumed field are still recorded, but downgraded: drift becomes `non_breaking` with `outsideConsumerContract: true`, and contract issues get `severity: "info"`. They no longer fail the check. Status, content-type and header problems always count.

### Setup step (`setupStep`): log in, then call

```jsonc
"setupStep": {
  "url": "https://api.example.com/auth/login",
  "method": "POST",                      // GET POST PUT PATCH
  "headers": {},                         // non-secret only
  "body": { "username": "svc", "password": "…" },   // secret: encrypted at rest, never returned
  "auth": null,                          // optional auth for the setup call itself (secret)
  "extract": [                           // 1–5 values injected into the monitored request
    { "from": "body",   "path": "access_token", "toHeader": "Authorization", "prefix": "Bearer " },
    { "from": "header", "name": "X-Session-Id", "toHeader": "X-Session-Id" }
  ]
}
```

The setup request runs before every check, through the same SSRF policy and limits. If it fails, the check fails with `setup_failed`. Extracted values are never stored or logged, and responses show `"secretsConfigured": true` in place of the body and auth.

### Check object

```jsonc
{
  "id": 41, "status": "failed",            // passed | degraded | failed
  "failureKind": "contract_violation",     // see ARCHITECTURE.md for the full list
  "errorMessage": "OpenAPI contract violated: $.id: expected integer, received string",
  "httpStatus": 200, "latencyMs": 84, "ttfbMs": 80, "attempts": 1,
  "contractIssues": [{ "kind": "body", "path": "$.id", "message": "$.id: expected integer, received string" }],
  "assertionResults": [ … ],
  "schemaChanges": [{ "kind": "property_renamed", "severity": "breaking", "path": "$.name", "from": "$.name", "to": "$.fullName", "message": "…" }],
  "observedSchema": { "types": ["object"], "properties": { … }, "required": [ … ] },
  "latency": { "anomalous": false, "reason": "within normal range (threshold 210ms)", … },
  // Where the time went, in ms (null = phase didn't happen: no DNS for an IP, no TLS for http)
  "timings": { "dnsMs": 12, "connectMs": 20, "tlsMs": 31, "waitMs": 18, "downloadMs": 3, "failedDuring": null },
  // "Is it me or them?" (null for passing checks); see below
  "diagnosis": { "verdict": "remote", "summary": "Their side: the API answered, but the response broke the contract.", "reasons": [ … ], "slowestPhase": null, "probe": null },
  // Results of the neighbouring checks (single-check endpoints only): a failure between two passes was a one-off
  "previousStatus": "passed", "nextStatus": "passed"
}
```

List endpoints include `verdict` (the diagnosis verdict alone) instead of the full `diagnosis`.

### "Is it me or them?" (`diagnosis`)

Every bad check (failed or degraded) gets a verdict:

| `verdict` | Meaning |
|---|---|
| `remote` | Their side: the API answered with an error or a broken contract; or it couldn't be reached while the reference sites could (the summary names the phase); or, for a slow check, their server was slow to answer, or connecting/the TLS handshake to them was slow while the reference sites answered at their usual speed ("on the way to their servers") |
| `local` | Your side: the reference sites didn't answer either; or, for a slow check, they were clearly slower than their usual speed (3x and +250 ms, or over 1 s), or somewhat slower (2x and +100 ms) while the address lookup or several network steps were slow; or the check ran within 3 minutes of Readback resuming after a gap with the extra time in DNS/connect/TLS (the network was still waking up) |
| `config` | Readback's own settings stopped the check (blocked destination, unusable configuration) |
| `unclear` | Not enough evidence either way, said plainly: no reference check was made, or only the address lookup was slow while your connection was fine (their DNS or your resolver) |

`evidence` says how much the evidence supports the verdict: `strong` (measured directly, or independent signals agree), `moderate` (one good signal, or not measured at the same instant; the summary then starts "Probably …") or `weak` (with `unclear`). List endpoints include it next to `verdict`.

`probe` shows the reference-site check when one was made: `{ reachable, slow, targets: [{ host, reachable, latencyMs, error }] }`. Reference sites are asked only when the API wasn't reached or was slow, with one shared result per 30 seconds. They default to Cloudflare and Google; set `CONNECTIVITY_PROBE_URLS` to change them, or to `none` to disable. For a slow check, `slowestPhase` (`{ phase, ms, typicalMs }`) is the phase that grew most against the monitor's recent healthy checks. The verdict is advisory: it is recorded and added to alerts as "Likely cause", but doesn't change when incidents open.

### Test before saving

`POST /api/monitors/test` accepts the same fields as create (all optional except `url`) and returns the outcome of one attempt as `result`, shaped like a check. Nothing is stored: no check, no incident, no baseline learning, no alert.

Pass `monitorId` to test an edit of a saved monitor. Any field you leave out comes from the saved monitor, including its stored credentials and login step, which never leave the server.

### Export and import

`GET /api/monitors/export` returns a document like:

```yaml
version: 1
monitors:
  - name: Users API
    url: https://api.example.com/users/1
    intervalSeconds: 300
    openapi: { spec: users-v1, method: GET, path: "/users/{id}" }
omittedSecrets:
  - { monitor: Users API, auth: bearer }
```

- Secrets (`auth`, `setupStep`) are never exported; `omittedSecrets` lists what to re-enter. You may add `auth` or `setupStep` to the file before importing.
- OpenAPI targets are exported by spec **name**, since ids differ between installations.
- `POST /api/monitors/import` takes `{ document, dryRun }`, where `document` is the YAML/JSON text or the parsed object. Monitors are matched by name: an existing name is updated (keeping stored secrets the file doesn't mention), a new name is created, and nothing is deleted.
- The whole document is validated first. If any monitor has a problem the response is `422` with `errors: [{ monitor, problems }]` and nothing is changed. `dryRun: true` reports `created` and `updated` without writing.

### Live updates

`GET /api/events` is a `text/event-stream`. After `event: ready` it sends `event: change` with `data: {"changed":["checks","incidents",…]}` whenever something changed, plus keep-alive comments. Events carry no data beyond the area names; clients re-fetch through the normal endpoints.

## Schema baselines and drift

| Method | Path | Description |
|---|---|---|
| GET | `/api/monitors/:id/baselines` | All baseline versions |
| POST | `/api/monitors/:id/baselines/reset` | Supersede the current baseline and relearn |
| GET | `/api/monitors/:id/drifts?status=open\|accepted\|superseded` | Drift records |
| GET | `/api/drifts/:id` | One drift |
| GET | `/api/monitors/:id/value-drifts` | Value changes: fields that started arriving `null` or empty → `{ valueDrifts: [{ path, kind: "became_null"\|"became_empty", beforeRate, afterRate, status: "open"\|"resolved", firstSeenAt, resolvedAt }] }`. Counts only; no values are stored |
| POST | `/api/drifts/:id/accept` | Accept: creates baseline version N+1 → `{ drift, baseline }` |
| GET | `/api/contracts` | Every monitor's request settings and learned shape, for `readback lock pull` → `{ contracts: [...] }`. A login step is described without its secrets: `setupStep: { url, method, headers, extract, hasBody, authHeaderNames }` |

Each contract has `name`, `method`, `url`, `headers` (non-secret only), `requestBody`, `auth` (the kind, e.g. `{ "type": "bearer" }`, never the value), `hasSetupStep`, `expectedStatusCodes`, `schemaIgnorePaths`, `consumedPaths`, `driftDetection` and `baseline` (`{ status, version, sampleCount, schema }` or `null`).

## OpenAPI specs

| Method | Path | Description |
|---|---|---|
| POST | `/api/specs` | `{ "name": "…", "document": "<yaml or json string>" \| {…} }` → spec + operations |
| GET | `/api/specs` | List |
| GET | `/api/specs/:id` | Spec, operations and document |
| DELETE | `/api/specs/:id` | 409 if any monitor uses it |
| GET | `/api/specs/:id/compare/:otherId` | Diff two stored versions → `{ diff, affectedMonitors }` |
| POST | `/api/specs/:id/compare` | `{ document }`: diff against a candidate that hasn't been uploaded |
| POST | `/api/specs/:id/migrate-monitors` | `{ toSpecId }`: move monitors to a new version → `{ moved, skipped }` |

### Version comparison

Changes are classified from the perspective of a **client** of the API:

| Severity | Examples |
|---|---|
| `breaking` | operation removed; 2xx response or media type removed; required property removed; property became optional or nullable; a new type or enum value can now be returned; new required parameter; request body became required |
| `warning` | optional property, response header or parameter removed; format or `oneOf`/`anyOf` changed (needs manual review) |
| `info` | additions; types narrowed; enum values removed; optional → required |

`affectedMonitors` lists, for each monitor bound to the old spec, the changes to *its* operation and whether that operation was removed. `migrate-monitors` skips monitors whose operation doesn't exist in the target, and reports them.

## Maintenance windows

| Method | Path | Description |
|---|---|---|
| GET | `/api/maintenance-windows?state=active\|upcoming\|past&monitorId=` | List |
| POST | `/api/maintenance-windows` | `{ monitorId \| null, startsAt?, endsAt, reason? }`; `null` = all monitors; max 31 days |
| POST | `/api/maintenance-windows/:id/end` | End now (an upcoming window is cancelled) |
| DELETE | `/api/maintenance-windows/:id` | Delete |

Checks keep running during a window and are stored with `inMaintenance: true`. They don't open, continue or resolve incidents, send alerts, change streak counters, feed latency or schema baselines, or count toward uptime.

## Deprecation announcements

Every response's `Deprecation`, `Sunset` and `Link` (`rel="deprecation"` or `rel="sunset"`) headers are read. A monitor (and its `/api/dashboard` row) carries the latest announcement, or `null`:

```jsonc
"deprecation": { "deprecated": true, "since": "2026-01-01T00:00:00.000Z", "sunset": "2026-12-14T00:00:00.000Z", "link": "https://dev.example.com/v2-migration" }
```

A check that carries an announcement still passes. Each distinct announcement appears once in the activity feed.

## Observation coverage

`GET /api/coverage?hours=24` (1–2160) answers "was Readback watching?":

```jsonc
{
  "hours": 24, "from": "…", "to": "…",
  "observer": { "running": true, "watchingSince": "2026-11-14T09:25:49Z", "lastSeenAt": "…" },  // null before any worker has run
  "coveragePct": 62.4,            // share of the window Readback was running
  "blindSeconds": 32605, "missedChecks": 162,
  "gaps": [{ "id": 1, "startedAt": "…", "endedAt": "…", "source": "heartbeat", "durationSeconds": 32605, "missedChecks": 162 }],
  "monitors": [{ "monitorId": 1, "name": "GitHub", "coveragePct": 62.4, "blindSeconds": 32605, "missedChecks": 36 }]
}
```

Each running worker refreshes a shared heartbeat every 15 s; a silence longer than 2 minutes is recorded as a gap. An ongoing gap (no worker running now) has `id: null` and `endedAt: null`. Gaps with `source: "check_history"` were inferred once, at upgrade time, from silences in older check history. A monitor's coverage counts from when it was created; `missedChecks` estimates the scheduled checks that didn't run.

## Incidents

| Method | Path | Description |
|---|---|---|
| GET | `/api/incidents?status=open\|resolved&monitorId=&limit=` | List |
| GET | `/api/incidents/:id` | `{ incident, events, evidence, notifications, blindSpots }`; `blindSpots` are periods Readback wasn't running during the incident or just before it opened |
| POST | `/api/incidents/:id/analysis[?force=true]` | AI analysis (if enabled); reused when evidence is unchanged |
| GET | `/api/incidents/:id/analysis` | Latest stored analysis |

### AI analysis (optional)

Enabled with `AI_ANALYSIS_ENABLED=true` and an Anthropic API key; otherwise the endpoint returns `503 ai_disabled`. The response:

```jsonc
{ "analysis": {
    "model": "claude-opus-5-5",
    "analysis": {
      "summary": "…",
      "observedFacts": [{ "statement": "$.name is missing in check 41", "checkIds": [41] }],
      "hypotheses": [{ "statement": "The field may have been renamed to fullName", "confidence": "medium", "supportingCheckIds": [41] }],
      "suggestedNextSteps": ["…"],
      "insufficientEvidence": false,
      "insufficientEvidenceReason": ""
    },
    "grounding": { "grounded": true, "violations": [] } } }
```

Before an analysis is stored, any fact that cites an unknown check, or mentions a JSON path or HTTP status that isn't in the evidence, is removed and listed under `grounding.violations`. Provider failures and refusals return `502 ai_unavailable`.

## Public status page

`GET /public/status` needs no token and returns `404` unless `PUBLIC_STATUS_PAGE=true`. The dashboard renders it at `/#/status`.

```json
{ "generatedAt": "…", "days": 30, "overall": "operational",
  "monitors": [{ "name": "Users API", "state": "operational", "uptimePercent": 99.95, "lastCheckedAt": "…",
                 "incident": null, "daily": [{ "date": "2026-01-01", "uptimePercent": 100 }] }],
  "recentIncidents": [{ "monitor": "Users API", "title": "…", "openedAt": "…", "resolvedAt": "…" }] }
```

`state` is `operational`, `degraded`, `down`, `maintenance` or `unknown`. Only enabled monitors appear, and only names, states, uptime and incident titles are exposed — never URLs, errors or ids. Responses are cached for 10 seconds.

## Metrics

`GET /metrics` returns Prometheus text format and requires the API token as a bearer credential. It exposes:

- **Gauges:** `readback_monitors{state}`, `readback_open_incidents`, `readback_scheduler_lag_seconds`, `readback_notifications{status}` and `readback_oldest_pending_notification_seconds`.
- **Counters and histograms:** `readback_checks_total{status,failure_kind,trigger}`, `readback_check_duration_seconds`, `readback_webhook_deliveries_total{outcome}`, `readback_http_requests_total{method,status}` and `readback_http_request_duration_seconds`.

## Notifications

| Method | Path | Description |
|---|---|---|
| POST | `/api/notification-channels` | `{ name, url, kind? }` → channel + **one-time** `signingSecret`. `kind` is `webhook` (default), `slack` or `discord` |
| GET | `/api/notification-channels` | List |
| PATCH | `/api/notification-channels/:id` | `{ enabled }` |
| DELETE | `/api/notification-channels/:id` | Delete |
| GET | `/api/notifications` | Delivery log with per-attempt history |

### Slack and Discord

For `slack` and `discord` channels, `url` is the service's incoming-webhook URL and the message is formatted for that service (headline, monitor, endpoint, category, HTTP status and detail; duration and failure count on resolution). Text from monitored systems is escaped, so a monitor name or error message cannot trigger mentions or forge links.

### Webhook delivery

```http
POST <channel url>
Content-Type: application/json
X-Readback-Event: incident.opened
X-Readback-Delivery: 17
X-Readback-Signature: t=1794501333,v1=c8aae36f…
```

```json
{ "event": "incident.opened",
  "incident": { "id": 3, "status": "open", "category": "schema_drift", "title": "…", "failureCount": 1, "openedAt": "…" },
  "monitor": { "id": 1, "name": "…", "url": "…" },
  "check": { "id": 41, "status": "failed", "failureKind": "schema_drift", "errorMessage": "…", "httpStatus": 200, "latencyMs": 84 },
  "deliveryId": 17, "sentAt": "…" }
```

To verify a delivery, compute `HMAC_SHA256(secret, "<t>.<raw body>")`, compare it to `v1` in constant time, and reject stale timestamps. Use `X-Readback-Delivery` to de-duplicate. Failed deliveries are retried up to 8 times with exponential backoff (10 s, then 20 s, … up to 1 h, jittered).
