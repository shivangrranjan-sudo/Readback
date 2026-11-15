# Security model

Readback makes outbound HTTP requests to user-supplied URLs and stores credentials for third-party APIs. Both are classic attack surfaces.

## 1. SSRF (server-side request forgery)

**Threat.** A user points a monitor at internal infrastructure and reads the response through check results. Examples:
- `http://169.254.169.254/latest/meta-data/` (cloud credentials),
- `http://localhost:5432`,
- `http://10.0.0.7:6379`.

**Controls** (in [src/security/ssrf.ts](../src/security/ssrf.ts) and [src/monitoring/httpClient.ts](../src/monitoring/httpClient.ts)):

| Layer | Control |
|---|---|
| URL | `http`/`https` only; no `user:pass@`; parsed with WHATWG `URL`, which normalizes `http://2130706433/` and `http://0x7f000001/` to `127.0.0.1` |
| Address policy | Only addresses that `ipaddr.js` classifies as `unicast` are allowed. Rejected: loopback, RFC 1918, link-local (incl. metadata), CGNAT, multicast, broadcast, reserved, benchmarking, IPv6 ULA (incl. AWS `fd00:ec2::254`), and IPv4-embedding IPv6 forms (IPv4-mapped is unwrapped and judged as IPv4; NAT64 `64:ff9b::/96`, 6to4 and Teredo are rejected) |
| Connect-time enforcement | The policy runs inside the socket's DNS `lookup` hook, so the address validated *is* the address connected to. This defeats DNS rebinding (public IP at check time, private at connect time). If **any** resolved address is private, the request fails |
| No connection reuse | `agent: false`: every check does a fresh lookup and connect |
| Redirects | Off by default. When enabled: max 5, each hop re-validated, HTTPS→HTTP downgrades refused, and credential headers stripped when the origin changes |
| Resource limits | Overall deadline (covering connect, redirects and body), response-size cap applied **after** decompression (zip-bomb safe), bounded retries |
| Configuration-time check | Creating or updating a monitor or webhook resolves the host and rejects internal targets early. This is for UX only; connect-time enforcement is authoritative |
| Webhooks | Delivered through the same client and policy |

**Allow-list.** `SSRF_ALLOWED_HOSTS` (`host` or `host:port`) exists only so the local demo API can be monitored. It is empty by default, logs a warning when set, and should stay empty in production.

**Residual risk.** Public services *reachable from the server* are reachable by design. Deploy behind egress rules if the network has sensitive public-IP services. Keep the API token private: anyone with it can make the server issue requests.

**Reference-site checks** ("is it me or them?", D24) are the only outbound requests not configured per monitor. They go to the operator-set `CONNECTIVITY_PROBE_URLS` (Cloudflare and Google by default; `none` disables them), through the same SSRF policy, as a plain GET with no credentials, headers or monitor data. Only the host name, reachability and timing are stored.

**The contract lockfile** is committed, so it may never contain a credential: credential headers, credential-looking query parameters, and credential-looking fields in request bodies (including a login step's body, such as `password`) must be `${ENV}` references, checked when the file is written and when it is read. `GET /api/contracts` decrypts a monitor's login step only to describe it (whether it has a body, which headers carry credentials); the values never leave the server. `lock verify` refuses private and loopback destinations unless `--allow-host` names them, because the file can be edited by a pull request while CI holds secrets.

## 2. Credentials at rest

- Monitor auth (bearer token, custom header, basic auth) is encrypted with **AES-256-GCM**:
  - a random 96-bit IV per encryption,
  - an authentication tag (tampering is detected),
  - associated data binding the ciphertext to its purpose (monitor auth vs webhook signing secret).
- **Key ring.** `CREDENTIALS_ENCRYPTION_KEYS=k2:…,k1:…`. The first key encrypts and all keys decrypt, and each envelope records its key id, so keys can be rotated without downtime.
- Keys live in the environment, never in the database. A DB dump alone doesn't reveal secrets.
- The API returns only `{"type": "bearer", "configured": true}`. Secrets are write-only.
- Sensitive-looking headers (`Authorization`, `X-Api-Key`, `*token*`, `*secret*`, …) are rejected in the plain `headers` field, so they can't bypass encryption.
- Webhook signing secrets are generated server-side, shown **once**, and stored encrypted.

**Setup steps (login before a check).**
- The request body and any auth are encrypted under a separate purpose (`monitor-setup-step`).
- Plain setup headers go through the same credential-header rejection as monitor headers.
- Extracted tokens live only in memory for one check: they are never persisted or logged, and errors name the path or header, not the value.
- The setup URL goes through the same SSRF validation and connect-time enforcement as the main request.

## 3. Logging and stored evidence

- Every log line passes through central redaction. It masks values under sensitive keys, `Bearer`/`Basic` credentials, secret-looking query parameters and URL user-info.
- Access logs record paths only, never query strings.
- Checks store the response *structure*, not response bodies. Webhook payloads redact secret-looking query parameters from monitor URLs.
- Errors never include ciphertext or key material.

## 4. AI analysis data minimisation

The optional AI feature is off by default (`AI_ANALYSIS_ENABLED`). When enabled, the model receives evidence built by [src/ai/evidence.ts](../src/ai/evidence.ts):
- **Included:** failure kinds, HTTP status codes, latencies, check ids, JSON *paths* of contract issues and schema changes, assertion descriptions (which come from the user's own configuration), and the endpoint as scheme + host + path.
- **Never included:** response bodies or values, headers, credentials, setup-step data, or URL query strings.
- **Stored error messages are only forwarded where Readback generates them without echoing response content.** JSON-parser errors can quote the body, so they are replaced with a fixed summary.

Tests assert that none of these secrets or values appear in the evidence ([test/ai.test.ts](../test/ai.test.ts)).

## 5. API surface

- Every `/api` route and `/metrics` requires `Authorization: Bearer $API_TOKEN`, compared in constant time.
- **Brute-force brake:** after 10 wrong tokens from one address within a minute, that address gets `429` until the minute passes. It is refused before its token is examined, so guessing can't continue during the lockout. Requests with no credentials are not counted. Behind a reverse proxy, set `TRUST_PROXY_HOPS` so the real client address is used (otherwise all clients share the proxy's address).
- **Content-Security-Policy** on every response: scripts, styles, images and connections only from the dashboard's own origin, no inline scripts, no framing.
- **The public status page is opt-in** (`PUBLIC_STATUS_PAGE`) and minimal: names, states, uptime and incident titles only. URLs, error messages and ids are never included ([test/features.test.ts](../test/features.test.ts)), and the result is cached so the endpoint can't be used to load the database.
- **Exports never contain secrets**, and **alert text is escaped** for Slack and Discord so monitored systems cannot forge mentions or links.
- **"Test before save"** goes through the same SSRF policy and validation as a saved monitor.
- Bodies are limited to 2 MB, and all input is validated with zod (unknown fields rejected).
- Property paths reject `__proto__`, `constructor` and `prototype`.
- OpenAPI documents may only use local `$ref`s, and YAML alias expansion is capped.
- Other security headers: `nosniff`, `DENY` framing and `no-referrer`. `x-powered-by` is disabled.
- Docker: non-root user, production deps only, Postgres not published to the host, ports bound to `127.0.0.1`.

## 6. Repository hygiene

- `.env` is git-ignored and `.env.example` holds placeholders only.
- **Pre-commit hook** (`.githooks/pre-commit`, installed by `npm install`): scans staged files for credential patterns and blocks `.env` files.
- **CI:** the same scan over all files, **gitleaks** over full history, and `npm audit` on production dependencies.

## Reporting

Please report vulnerabilities privately to the maintainer rather than opening a public issue.
