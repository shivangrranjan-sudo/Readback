CREATE TABLE maintenance_windows (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  monitor_id  bigint REFERENCES monitors(id) ON DELETE CASCADE,  -- NULL = all monitors
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  reason      text CHECK (length(reason) <= 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT window_order CHECK (ends_at > starts_at)
);
CREATE INDEX maintenance_windows_time_idx ON maintenance_windows (ends_at, starts_at);

ALTER TABLE checks ADD COLUMN in_maintenance boolean NOT NULL DEFAULT false;

ALTER TABLE check_rollups ADD COLUMN maintenance integer NOT NULL DEFAULT 0;
