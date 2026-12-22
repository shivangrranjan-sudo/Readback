CREATE TABLE observer_heartbeat (
  id           smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  started_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE observation_gaps (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz NOT NULL,
  -- 'check_history' gaps were inferred once at upgrade time
  source      text NOT NULL DEFAULT 'heartbeat' CHECK (source IN ('heartbeat','check_history')),
  detected_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ended_at > started_at)
);
CREATE INDEX observation_gaps_time_idx ON observation_gaps (ended_at DESC);

INSERT INTO observation_gaps (started_at, ended_at, source)
SELECT prev_at, started_at, 'check_history'
  FROM (SELECT started_at, lag(started_at) OVER (ORDER BY started_at) AS prev_at
          FROM checks WHERE trigger = 'scheduled') t
 WHERE prev_at IS NOT NULL
   AND started_at - prev_at > make_interval(secs => GREATEST(1800, 2 * COALESCE((SELECT max(interval_seconds) FROM monitors), 0)));

ALTER TABLE checks ADD COLUMN timings jsonb;
ALTER TABLE checks ADD COLUMN diagnosis jsonb;
