ALTER TABLE monitors ADD COLUMN consumed_paths text[] NOT NULL DEFAULT '{}';
