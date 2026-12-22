-- A stored catalog belongs to the endpoint that served it. Existing rows came from the default.
ALTER TABLE model_catalog ADD COLUMN endpoint text NOT NULL DEFAULT 'https://artificialanalysis.ai/api/v2/language/models';
