ALTER TABLE auth_sessions ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auth_sessions ADD COLUMN refresh_state TEXT NOT NULL DEFAULT 'idle'
  CHECK (refresh_state IN ('idle','refreshing','failed','outcome_unknown'));
ALTER TABLE auth_sessions ADD COLUMN refresh_owner TEXT;
ALTER TABLE auth_sessions ADD COLUMN refresh_started_at INTEGER;
ALTER TABLE auth_sessions ADD COLUMN refresh_finished_at INTEGER;
ALTER TABLE auth_sessions ADD COLUMN refresh_error_code TEXT;
