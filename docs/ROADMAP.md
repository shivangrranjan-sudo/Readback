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
- **CI command-line tool** (`diff`, `check`) with CI-friendly exit codes.
- **Test before save**, **monitors as code** (YAML export/import with dry run) and **live dashboard updates** (SSE).
- **Slack and Discord** alert formatting.
- **Public status page** (opt-in) with 30-day uptime.
- **Dashboard redesign:**
  - a sidebar shell, a command palette and shortcuts,
  - a fleet timeline and an activity feed,
  - a design system with light and dark themes,
  - toasts, loading placeholders and confirmations before deleting.
- **Hardening:** sign-in lockout, Content-Security-Policy, worst-case leases, independent worker jobs, resilient database pool and shutdown.

## Next

1. ~~Dashboard catch-up~~ (done: history charts, maintenance page and banner, spec comparison + migration, consumed fields and login step in the monitor form, AI analysis panel, System page).
2. **Dashboard usability:**
   - an assertion builder instead of raw JSON (click a field in a test result to assert on it),
   - side-by-side schema diff,
   - filters and the selected tab kept in the URL (shareable links),
   - a warning about unsaved changes in the monitor form,
   - a demo control panel.
3. **Browser tests** (Playwright) for the core dashboard flows.
4. **Run the live AI eval** (`npm run eval:ai -- --live`) and tune the prompt against it.
5. **Partition `checks` by month** if volume grows beyond what batched deletes handle comfortably.
6. **Per-monitor alert routing and severities**, and SLO targets with error budgets.
7. **Users and roles** with an audit log, replacing the single shared token.
8. **Private-location agent:** a small binary that runs checks inside a private network and reports back.
9. **Load-test numbers** (monitors per worker, checks per second) and a public demo deployment.
