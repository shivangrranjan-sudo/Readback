-- Hourly aggregates of checks, so raw check rows can be deleted after a
-- retention period without losing long-term uptime and latency history.
CREATE TABLE check_rollups (
  monitor_id      bigint NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  bucket_start    timestamptz NOT NULL,          -- start of the hour (UTC)
  total           integer NOT NULL,
  passed          integer NOT NULL,
  degraded        integer NOT NULL,
  failed          integer NOT NULL,
  latency_count   integer NOT NULL,
  latency_sum     bigint  NOT NULL,
  latency_min     integer,
  latency_max     integer,
  latency_p50     double precision,
  latency_p95     double precision,
  PRIMARY KEY (monitor_id, bucket_start)
);
CREATE INDEX check_rollups_bucket_idx ON check_rollups (bucket_start);

-- Retention deletes by age; this index keeps that cheap.
CREATE INDEX checks_started_at_idx ON checks (started_at);
