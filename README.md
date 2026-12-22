<h1><img src="docs/brand/readback-mark.svg" width="44" height="44" alt="" align="top"> Readback</h1>

Monitors the APIs your code depends on and tells you when a response changes shape, not just when it goes down.

An endpoint that used to return `{"id": 42, "name": "Alex"}` and now returns `{"id": 42, "fullName": "Alex"}` is still a 200. Readback flags it as a breaking change.

![Overview](docs/screenshots/overview.png)

> **Localhost only.** Readback runs on your own machine for now. It hasn't been deployed anywhere, and it isn't set up to be exposed to the internet.

## Features

- Checks responses against an OpenAPI spec, or learns the shape from healthy responses when there is no spec
- Flags removed, renamed and re-typed fields; new fields don't count as breaking
- Latency baselines per endpoint, incidents, and alerts to Slack, Discord or a webhook
- Tells you whether a failure is on your side or theirs
- Shows the periods when nothing was being checked (e.g. the machine was asleep)
- A CLI for CI: diff two specs, check a live API, or verify a contract lockfile

## Requirements

- Node.js 22.18 or newer
- Docker (optional, only for the PostgreSQL setup)

## Getting started

```bash
npm install
cp .env.example .env
```

Fill in two values in `.env`:

```bash
# API_TOKEN (what you sign in with)
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"

# CREDENTIALS_ENCRYPTION_KEYS
node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64'))"
```

Build the dashboard once:

```bash
cd web && npm install && npm run build && cd ..
```

Then start it:

```bash
npm run dev         # Readback on http://localhost:3000
npm run demo-api    # optional: a practice API on http://localhost:4000
npm run demo        # optional: a short scripted walkthrough
```

Open http://localhost:3000 and sign in with your `API_TOKEN`. It uses a built-in database (PGlite), so nothing else needs to be installed.

### With Docker

```bash
cp .env.example .env    # set API_TOKEN and CREDENTIALS_ENCRYPTION_KEYS
docker compose up --build
```

This runs PostgreSQL, the API, the worker and the demo API. The dashboard is on http://localhost:3000.

To watch real public APIs with a separate database and backups, see [docs/LOCAL-TESTING.md](docs/LOCAL-TESTING.md).

## The demo API

`demo-api/` can be broken on purpose so you can see what Readback catches:

```bash
curl -X POST http://localhost:4000/__control/scenario \
  -H "Content-Type: application/json" -d '{"scenario": "renamed_field"}'
```

Scenarios: `normal`, `missing_field`, `wrong_type`, `renamed_field`, `extra_field`, `nullable_field`, `nested_change`, `http_500`, `http_404`, `html_response`, `invalid_json`, `slow`, `timeout`.

## CLI

```bash
npm run cli -- diff old.yaml new.yaml          # exits 1 on a breaking change
npm run cli -- check --spec openapi.yaml --operation "GET /users/{id}" --url http://localhost:8080/users/1
```

Contract lockfile, for APIs without a spec:

```bash
npm run cli -- lock add "GitHub user" https://api.github.com/users/octocat
npm run cli -- types          # generate TypeScript types from the lockfile
npm run cli -- lock verify    # fail if the live API no longer matches
```

See [examples/consumer](examples/consumer) and [docs/CI-CONTRACTS.md](docs/CI-CONTRACTS.md).

## Tests

```bash
npm test
npm run typecheck
npm run test:e2e    # needs the dashboard built
```

## Docs

[Architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [Security](docs/SECURITY.md) · [Decisions](docs/DECISIONS.md) · [Roadmap](docs/ROADMAP.md)

## License

[MIT](LICENSE)
