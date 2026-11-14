# Roadmap

## Done

- **Core:** assertions, OpenAPI validation, inferred-schema drift with a review workflow, latency baselines, incidents, deduplicated webhook alerts, and a Postgres-backed scheduler.
- **Security:** SSRF protection, credential encryption, log redaction and secret scanning.
- **Tooling:** Docker Compose, CI (PGlite and real PostgreSQL), a React dashboard, the demo API and a scripted demo.
- **Check retention** with hourly rollups and a long-term history API.
- **Maintenance windows.**
- **Prometheus `/metrics`.**
- **Consumer-driven contracts** (`consumedPaths`).
- **OpenAPI version comparison** with affected-monitor reports and migration.
- **Setup steps** (log in, then call) with encrypted secrets.
- **AI incident analysis:** structured, grounded, advisory, with an evaluation harness.

## Next

1. **Dashboard catch-up.** These features are API-only for now:
   - a history chart from rollups,
   - a maintenance window UI,
   - a spec-comparison view,
   - consumed-paths and setup-step fields in the monitor form,
   - an AI analysis panel on the incident page.
2. **Dashboard usability:**
   - an assertion builder instead of raw JSON,
   - "test this monitor" before saving,
   - side-by-side schema diff,
   - live updates (SSE),
   - a demo control panel.
3. **Browser tests** (Playwright) for the core dashboard flows.
4. **Run the live AI eval** (`npm run eval:ai -- --live`) and tune the prompt against it.
5. **Partition `checks` by month** if volume grows beyond what batched deletes handle comfortably.
