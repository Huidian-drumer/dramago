CREATE TABLE IF NOT EXISTS oauth_flows (
  state_hash TEXT PRIMARY KEY,
  flow_cipher TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','consumed')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  session_hash TEXT PRIMARY KEY,
  user_sub TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('kinde','controlled')),
  csrf_hash TEXT NOT NULL,
  token_cipher TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_sub, expires_at);

CREATE TABLE IF NOT EXISTS ai_attempts (
  user_sub TEXT NOT NULL,
  request_id TEXT NOT NULL,
  authorization_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('planner','writer','validator','format_repair')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared','sent','succeeded','failed','outcome_unknown','rejected')),
  owner_nonce TEXT NOT NULL,
  prepared_at INTEGER NOT NULL,
  sent_at INTEGER,
  finished_at INTEGER,
  error_code TEXT,
  PRIMARY KEY (user_sub, request_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_attempts_user_time ON ai_attempts(user_sub, prepared_at);

CREATE TABLE IF NOT EXISTS ai_authorizations (
  user_sub TEXT NOT NULL,
  authorization_id TEXT NOT NULL,
  allowed_roles TEXT NOT NULL,
  provider_models_hash TEXT NOT NULL,
  max_calls INTEGER NOT NULL CHECK (max_calls BETWEEN 1 AND 4),
  used_calls INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_sub, authorization_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_authorizations_expiry ON ai_authorizations(expires_at);

CREATE TABLE IF NOT EXISTS ai_active_users (
  user_sub TEXT PRIMARY KEY,
  attempt_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_rate_buckets (
  subject_hash TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (subject_hash, bucket_start)
);
