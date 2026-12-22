CREATE TABLE incident_analyses (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id    bigint NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  model          text NOT NULL,
  evidence_hash  text NOT NULL,
  analysis       jsonb NOT NULL,
  grounding      jsonb NOT NULL,
  input_tokens   integer,
  output_tokens  integer,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incident_analyses_incident_idx ON incident_analyses (incident_id, created_at DESC);
