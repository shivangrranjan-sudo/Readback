-- Deprecation / Sunset announcements read from response headers.
-- monitors.deprecation is the latest announcement (null when the last response
-- had none); deprecation_notices records each distinct announcement once, so
-- the activity feed can say when it was first seen.
ALTER TABLE monitors ADD COLUMN deprecation jsonb;

CREATE TABLE deprecation_notices (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id    bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  fingerprint   text NOT NULL,
  notice        jsonb NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (monitor_id, fingerprint)
);
CREATE INDEX deprecation_notices_seen_idx ON deprecation_notices (first_seen_at DESC);

-- Value drift: per-check statistics about values (never the values):
--   { "$.items": { "n": 10, "null": 0, "empty": 10 }, ... }
ALTER TABLE checks ADD COLUMN value_stats jsonb;

-- A distinct value-drift finding, like schema_drifts but about how values
-- behave (a field that started arriving null or empty). Informational.
CREATE TABLE value_drifts (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id     bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  path           text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('became_null','became_empty')),
  before_rate    real NOT NULL,
  after_rate     real NOT NULL,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  first_check_id bigint REFERENCES checks(id) ON DELETE SET NULL,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz
);
-- One open finding per field and kind.
CREATE UNIQUE INDEX value_drifts_open_idx ON value_drifts (monitor_id, path, kind) WHERE status = 'open';
CREATE INDEX value_drifts_monitor_idx ON value_drifts (monitor_id, first_seen_at DESC);
