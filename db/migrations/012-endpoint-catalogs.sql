-- Catalogs stored with the endpoint that served them. The older model_catalog table does not record
-- one, and it may have been a custom endpoint, so its row is not copied. The table stays because
-- dashboards from before this migration may still be using it during an upgrade.
CREATE TABLE endpoint_catalogs (
  endpoint text PRIMARY KEY,
  fetched_at timestamptz NOT NULL,
  tier text NOT NULL,
  models jsonb NOT NULL
);
