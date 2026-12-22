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

-- per-path value stats, never the values themselves
ALTER TABLE checks ADD COLUMN value_stats jsonb;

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
CREATE UNIQUE INDEX value_drifts_open_idx ON value_drifts (monitor_id, path, kind) WHERE status = 'open';
CREATE INDEX value_drifts_monitor_idx ON value_drifts (monitor_id, first_seen_at DESC);
