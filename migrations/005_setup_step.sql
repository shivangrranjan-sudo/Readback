-- Optional setup request (e.g. login) executed before each check.
-- setup_step holds the non-secret part (url, method, headers, extraction
-- rules); the body and credentials are an AES-GCM envelope.
ALTER TABLE monitors ADD COLUMN setup_step jsonb;
ALTER TABLE monitors ADD COLUMN setup_secret_encrypted text;
ALTER TABLE monitors ADD CONSTRAINT setup_complete CHECK ((setup_step IS NULL) = (setup_secret_encrypted IS NULL));
