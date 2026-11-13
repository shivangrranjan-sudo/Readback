# Roadmap

## Done (stages 1–6 of the brief)

- Assertion engine, OpenAPI validation, inferred-schema drift with a review workflow
- Latency baselines, incident lifecycle, deduplicated webhook alerts
- Postgres-backed scheduler and worker
- SSRF protection, credential encryption, log redaction, secret scanning
- Docker Compose, CI (PGlite + real PostgreSQL), React dashboard, demo API and scripted demo

## Next, in priority order

1. **Check retention and aggregation.** Delete raw checks after *N* days and keep hourly rollups (count, failures, p50/p95 latency). Partition `checks` by month if volume grows.
2. **Breaking-change diff between two OpenAPI versions.** When a new spec version is uploaded, compare it with the old one to answer "which monitored operations does this change break?" before deploying.
3. **Consumer-driven contracts.** Let a monitor declare only the fields *its* client actually reads. Drift outside those fields becomes informational, which cuts false positives sharply for large responses.
4. **Multi-step checks.** For example, log in → take the token → call the endpoint. This covers APIs that need a short-lived token.
5. **Maintenance windows / silencing.** Suppress alerts (but keep recording checks) during planned work.
6. **Self-observability.** Expose a `/metrics` endpoint (check duration histogram, queue lag = `now() - min(next_run_at)` of due monitors, webhook failure rate).
7. **AI incident summaries (stage 7).**
   - **Input:** the incident timeline, failure kinds, schema changes and contract issues, each tagged with its check id. Never response bodies, headers or credentials, which the storage design already guarantees.
   - **Output:** structured `{ facts[], hypotheses[], suggestedChecks[], insufficientEvidence }`, where every fact must cite check ids.
   - **Evaluation:** an offline suite of seeded incidents from the demo scenarios with expected facts; score citation accuracy and penalise any claim that isn't backed by evidence.
   - Incident state and contract validity stay fully deterministic.
