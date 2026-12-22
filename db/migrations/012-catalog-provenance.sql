-- A stored catalog belongs to the endpoint that served it. Rows from before this migration did not
-- record one, and it may have been a custom endpoint, so they stay NULL and are never served.
-- IF NOT EXISTS and the resets cover preview databases that ran an unreleased form of this migration.
ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS endpoint text;
ALTER TABLE model_catalog ALTER COLUMN endpoint DROP NOT NULL, ALTER COLUMN endpoint DROP DEFAULT;
UPDATE model_catalog SET endpoint = NULL;
