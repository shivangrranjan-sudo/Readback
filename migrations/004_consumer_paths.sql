-- Consumer-driven contracts: the response fields this monitor's client
-- actually reads. They must be present, and changes elsewhere in the
-- response are reported as informational instead of failing the check.
ALTER TABLE monitors ADD COLUMN consumed_paths text[] NOT NULL DEFAULT '{}';
