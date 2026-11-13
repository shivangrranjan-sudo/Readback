-- ContractPulse initial schema.
-- Conventions: bigint identity PKs, timestamptz everywhere, CHECK constraints
-- for enumerations (simpler to evolve than Postgres ENUM types), jsonb for
-- structured evidence that we read back whole but rarely query into.

CREATE TABLE openapi_specs (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  title            text,
  spec_version     text,
  openapi_version  text NOT NULL,
  document         jsonb NOT NULL,
  content_hash     text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE monitors (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  url                   text NOT NULL CHECK (length(url) <= 2048),
  method                text NOT NULL DEFAULT 'GET'
                        CHECK (method IN ('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS')),
  headers               jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_body          text,
  -- Auth: non-secret description (type, header name) in auth_meta, the secret
  -- itself only as an AES-GCM envelope. Both null when no auth is configured.
  auth_meta             jsonb,
  auth_encrypted        text,
  assertions            jsonb NOT NULL DEFAULT '[]'::jsonb,
  expected_status_codes integer[],
  openapi_spec_id       bigint REFERENCES openapi_specs(id) ON DELETE RESTRICT,
  openapi_method        text,
  openapi_path          text,
  drift_detection       boolean NOT NULL DEFAULT true,
  schema_ignore_paths   text[] NOT NULL DEFAULT '{}',
  baseline_samples      integer NOT NULL DEFAULT 5 CHECK (baseline_samples BETWEEN 1 AND 100),
  interval_seconds      integer NOT NULL DEFAULT 300 CHECK (interval_seconds BETWEEN 10 AND 86400),
  timeout_ms            integer NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 100 AND 60000),
  follow_redirects      boolean NOT NULL DEFAULT false,
  max_retries           integer NOT NULL DEFAULT 1 CHECK (max_retries BETWEEN 0 AND 5),
  failure_threshold     integer NOT NULL DEFAULT 1 CHECK (failure_threshold BETWEEN 1 AND 20),
  recovery_threshold    integer NOT NULL DEFAULT 1 CHECK (recovery_threshold BETWEEN 1 AND 20),
  enabled               boolean NOT NULL DEFAULT true,
  -- Incident streak counters, updated in the same transaction as each check.
  consecutive_failures  integer NOT NULL DEFAULT 0,
  consecutive_successes integer NOT NULL DEFAULT 0,
  -- Scheduling: next_run_at is when the monitor is due; lease_expires_at is
  -- set while a worker is executing it (prevents overlapping runs).
  next_run_at           timestamptz NOT NULL DEFAULT now(),
  lease_expires_at      timestamptz,
  last_checked_at       timestamptz,
  last_status           text CHECK (last_status IN ('passed','degraded','failed')),
  latency_baseline_since timestamptz NOT NULL DEFAULT now(),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT openapi_target_complete CHECK (
    (openapi_spec_id IS NULL AND openapi_method IS NULL AND openapi_path IS NULL) OR
    (openapi_spec_id IS NOT NULL AND openapi_method IS NOT NULL AND openapi_path IS NOT NULL)
  ),
  CONSTRAINT auth_complete CHECK ((auth_meta IS NULL) = (auth_encrypted IS NULL))
);

-- The scheduler's hot query: enabled monitors that are due.
CREATE INDEX monitors_due_idx ON monitors (next_run_at) WHERE enabled;

-- Inferred schema baselines are versioned and never mutated after activation.
CREATE TABLE schema_baselines (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id     bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  version        integer NOT NULL,
  status         text NOT NULL CHECK (status IN ('learning','active','superseded')),
  schema         jsonb,
  sample_count   integer NOT NULL DEFAULT 0,
  origin         text NOT NULL CHECK (origin IN ('learned','accepted_drift','reset')),
  source_drift_id bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  activated_at   timestamptz,
  superseded_at  timestamptz,
  UNIQUE (monitor_id, version)
);
-- At most one learning/active baseline per monitor.
CREATE UNIQUE INDEX schema_baselines_current_idx ON schema_baselines (monitor_id)
  WHERE status IN ('learning','active');

CREATE TABLE checks (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id        bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  trigger           text NOT NULL CHECK (trigger IN ('manual','scheduled')),
  status            text NOT NULL CHECK (status IN ('passed','degraded','failed')),
  failure_kind      text,
  error_message     text,
  http_status       integer,
  latency_ms        integer,
  ttfb_ms           integer,
  content_type      text,
  response_bytes    integer,
  final_url         text,
  attempts          integer NOT NULL DEFAULT 1,
  assertion_results jsonb NOT NULL DEFAULT '[]'::jsonb,
  contract_issues   jsonb NOT NULL DEFAULT '[]'::jsonb,
  schema_changes    jsonb NOT NULL DEFAULT '[]'::jsonb,
  observed_schema   jsonb,
  latency           jsonb,
  baseline_id       bigint REFERENCES schema_baselines(id) ON DELETE SET NULL,
  started_at        timestamptz NOT NULL,
  finished_at       timestamptz NOT NULL
);
CREATE INDEX checks_monitor_time_idx ON checks (monitor_id, started_at DESC);

-- A distinct schema change observed against a specific baseline. Repeated
-- observations of the same change bump `occurrences` instead of creating rows.
CREATE TABLE schema_drifts (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id      bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  baseline_id     bigint NOT NULL REFERENCES schema_baselines(id) ON DELETE CASCADE,
  fingerprint     text NOT NULL,
  severity        text NOT NULL CHECK (severity IN ('breaking','non_breaking')),
  changes         jsonb NOT NULL,
  observed_schema jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','superseded')),
  occurrences     integer NOT NULL DEFAULT 1,
  first_check_id  bigint REFERENCES checks(id) ON DELETE SET NULL,
  last_check_id   bigint REFERENCES checks(id) ON DELETE SET NULL,
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz,
  UNIQUE (baseline_id, fingerprint)
);
CREATE INDEX schema_drifts_monitor_idx ON schema_drifts (monitor_id, last_seen_at DESC);

ALTER TABLE schema_baselines
  ADD CONSTRAINT schema_baselines_source_drift_fk
  FOREIGN KEY (source_drift_id) REFERENCES schema_drifts(id) ON DELETE SET NULL;

CREATE TABLE incidents (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id             bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  status                 text NOT NULL CHECK (status IN ('open','resolved')),
  category               text NOT NULL,
  title                  text NOT NULL,
  failure_count          integer NOT NULL DEFAULT 1,
  first_check_id         bigint REFERENCES checks(id) ON DELETE SET NULL,
  last_failure_check_id  bigint REFERENCES checks(id) ON DELETE SET NULL,
  resolving_check_id     bigint REFERENCES checks(id) ON DELETE SET NULL,
  opened_at              timestamptz NOT NULL DEFAULT now(),
  resolved_at            timestamptz,
  CONSTRAINT resolved_has_time CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);
-- The deduplication guarantee: one open incident per monitor, enforced by the
-- database even under concurrent writers.
CREATE UNIQUE INDEX incidents_one_open_per_monitor ON incidents (monitor_id) WHERE status = 'open';
CREATE INDEX incidents_opened_idx ON incidents (opened_at DESC);

CREATE TABLE incident_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id bigint NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('opened','category_changed','resolved')),
  check_id    bigint REFERENCES checks(id) ON DELETE SET NULL,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incident_events_incident_idx ON incident_events (incident_id, id);

CREATE TABLE notification_channels (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind              text NOT NULL DEFAULT 'webhook' CHECK (kind IN ('webhook')),
  url               text NOT NULL,
  -- HMAC signing secret for webhook payloads (encrypted at rest).
  secret_encrypted  text NOT NULL,
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Transactional outbox: a row is inserted in the same transaction that opens
-- or resolves an incident, then delivered asynchronously with retries. The
-- unique key makes "notify once per incident transition per channel" a
-- database guarantee.
CREATE TABLE notifications (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel_id       bigint NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  incident_id      bigint NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  event            text NOT NULL CHECK (event IN ('incident.opened','incident.resolved')),
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  UNIQUE (channel_id, incident_id, event)
);
CREATE INDEX notifications_due_idx ON notifications (next_attempt_at) WHERE status = 'pending';

CREATE TABLE notification_attempts (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  notification_id  bigint NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  attempt_number   integer NOT NULL,
  http_status      integer,
  error            text,
  duration_ms      integer,
  attempted_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_attempts_idx ON notification_attempts (notification_id, id);
