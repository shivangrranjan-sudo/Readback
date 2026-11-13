# Security model

ContractPulse makes outbound HTTP requests to user-supplied URLs and stores credentials for third-party APIs. Both are classic attack surfaces.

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

## 3. Logging and stored evidence

- Every log line passes through central redaction. It masks values under sensitive keys, `Bearer`/`Basic` credentials, secret-looking query parameters and URL user-info.
- Access logs record paths only, never query strings.
- Checks store the response *structure*, not response bodies. Webhook payloads redact secret-looking query parameters from monitor URLs.
- Errors never include ciphertext or key material.

## 4. API surface

- Every `/api` route requires `Authorization: Bearer $API_TOKEN`, compared in constant time.
- Bodies are limited to 2 MB, and all input is validated with zod (unknown fields rejected).
- Property paths reject `__proto__`, `constructor` and `prototype`.
- OpenAPI documents may only use local `$ref`s, and YAML alias expansion is capped.
- Security headers: `nosniff`, `DENY` framing and `no-referrer`. `x-powered-by` is disabled.
- Docker: non-root user, production deps only, Postgres not published to the host, ports bound to `127.0.0.1`.

## 5. Repository hygiene

- `.env` is git-ignored and `.env.example` holds placeholders only.
- **Pre-commit hook** (`.githooks/pre-commit`, installed by `npm install`): scans staged files for credential patterns and blocks `.env` files.
- **CI:** the same scan over all files, **gitleaks** over full history, and `npm audit` on production dependencies.

## Reporting

Please report vulnerabilities privately to the maintainer rather than opening a public issue.
