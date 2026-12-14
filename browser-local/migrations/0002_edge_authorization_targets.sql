ALTER TABLE ai_authorizations ADD COLUMN allowed_targets TEXT;

UPDATE ai_authorizations SET allowed_targets = '' WHERE allowed_targets IS NULL;
