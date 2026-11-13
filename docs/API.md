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

Unauthenticated: `GET /health` (liveness) and `GET /ready` (database reachable).

## Monitors

| Method | Path | Description |
|---|---|---|
| GET | `/api/dashboard` | Per-monitor summary: last status, last 30 results, open incident, drift count |
| GET | `/api/monitors` | List monitors |
| POST | `/api/monitors` | Create (see body below) |
| GET | `/api/monitors/:id` | Monitor + current baseline summary |
| PATCH | `/api/monitors/:id` | Partial update (any create field) |
| DELETE | `/api/monitors/:id` | Delete with all history |
| POST | `/api/monitors/:id/check` | Run a check now → `{ check, incident }` |
| GET | `/api/monitors/:id/checks?limit=&before=&status=` | Check history (cursor pagination by id) |
| GET | `/api/checks/:checkId` | Full check detail |
| GET | `/api/monitors/:id/latency?points=` | Latency series + robust baseline + threshold |
| POST | `/api/monitors/:id/latency/reset` | Start a new latency baseline window |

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
  "latency": { "anomalous": false, "reason": "within normal range (threshold 210ms)", … }
}
```

## Schema baselines and drift

| Method | Path | Description |
|---|---|---|
| GET | `/api/monitors/:id/baselines` | All baseline versions |
| POST | `/api/monitors/:id/baselines/reset` | Supersede the current baseline and relearn |
| GET | `/api/monitors/:id/drifts?status=open\|accepted\|superseded` | Drift records |
| GET | `/api/drifts/:id` | One drift |
| POST | `/api/drifts/:id/accept` | Accept: creates baseline version N+1 → `{ drift, baseline }` |

## OpenAPI specs

| Method | Path | Description |
|---|---|---|
| POST | `/api/specs` | `{ "name": "…", "document": "<yaml or json string>" \| {…} }` → spec + operations |
| GET | `/api/specs` | List |
| GET | `/api/specs/:id` | Spec, operations and document |
| DELETE | `/api/specs/:id` | 409 if any monitor uses it |

## Incidents

| Method | Path | Description |
|---|---|---|
| GET | `/api/incidents?status=open\|resolved&monitorId=&limit=` | List |
| GET | `/api/incidents/:id` | `{ incident, events, evidence, notifications }` |

## Notifications

| Method | Path | Description |
|---|---|---|
| POST | `/api/notification-channels` | `{ name, url }` → channel + **one-time** `signingSecret` |
| GET | `/api/notification-channels` | List |
| PATCH | `/api/notification-channels/:id` | `{ enabled }` |
| DELETE | `/api/notification-channels/:id` | Delete |
| GET | `/api/notifications` | Delivery log with per-attempt history |

### Webhook delivery

```http
POST <channel url>
Content-Type: application/json
X-ContractPulse-Event: incident.opened
X-ContractPulse-Delivery: 17
X-ContractPulse-Signature: t=1794501333,v1=c8aae36f…
```

```json
{ "event": "incident.opened",
  "incident": { "id": 3, "status": "open", "category": "schema_drift", "title": "…", "failureCount": 1, "openedAt": "…" },
  "monitor": { "id": 1, "name": "…", "url": "…" },
  "check": { "id": 41, "status": "failed", "failureKind": "schema_drift", "errorMessage": "…", "httpStatus": 200, "latencyMs": 84 },
  "deliveryId": 17, "sentAt": "…" }
```

To verify a delivery, compute `HMAC_SHA256(secret, "<t>.<raw body>")`, compare it to `v1` in constant time, and reject stale timestamps. Use `X-ContractPulse-Delivery` to de-duplicate. Failed deliveries are retried up to 8 times with exponential backoff (10 s, then 20 s, … up to 1 h, jittered).
