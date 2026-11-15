-- Observation coverage: knowing when Readback was NOT watching.
--
-- Every running worker refreshes one shared heartbeat row. When a worker finds
-- the previous heartbeat older than the gap threshold, nobody was checking in
-- between (laptop asleep or off, container stopped, database unreachable), so
-- it records that period as an observation gap. One row for all workers means
-- a gap is only recorded when every worker was down.
CREATE TABLE observer_heartbeat (
  id           smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  started_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE observation_gaps (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Last moment a worker was known to be running.
  started_at  timestamptz NOT NULL,
  -- First moment a worker was running again.
  ended_at    timestamptz NOT NULL,
  -- 'heartbeat': measured. 'check_history': inferred once, at upgrade time,
  -- from silences in the check history that predate the heartbeat.
  source      text NOT NULL DEFAULT 'heartbeat' CHECK (source IN ('heartbeat','check_history')),
  detected_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ended_at > started_at)
);
CREATE INDEX observation_gaps_time_idx ON observation_gaps (ended_at DESC);

-- Backfill: long silences in the existing check history. "Long" means no
-- scheduled check from any monitor for over twice the longest interval (and
-- at least 30 minutes), which normal scheduling can't produce.
INSERT INTO observation_gaps (started_at, ended_at, source)
SELECT prev_at, started_at, 'check_history'
  FROM (SELECT started_at, lag(started_at) OVER (ORDER BY started_at) AS prev_at
          FROM checks WHERE trigger = 'scheduled') t
 WHERE prev_at IS NOT NULL
   AND started_at - prev_at > make_interval(secs => GREATEST(1800, 2 * COALESCE((SELECT max(interval_seconds) FROM monitors), 0)));

-- "Is it me or them?": where the time went in each check, and the verdict.
--   timings:   { dnsMs, connectMs, tlsMs, waitMs, downloadMs, failedDuring }
--   diagnosis: { verdict, summary, reasons[], probe? }   (no response content)
ALTER TABLE checks ADD COLUMN timings jsonb;
ALTER TABLE checks ADD COLUMN diagnosis jsonb;
