ALTER TABLE monitors ADD COLUMN setup_step jsonb;
ALTER TABLE monitors ADD COLUMN setup_secret_encrypted text;
ALTER TABLE monitors ADD CONSTRAINT setup_complete CHECK ((setup_step IS NULL) = (setup_secret_encrypted IS NULL));
