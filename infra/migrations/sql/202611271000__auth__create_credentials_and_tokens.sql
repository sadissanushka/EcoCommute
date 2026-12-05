-- Migration: 202611271000__auth__create_credentials_and_tokens.sql
-- Schema: auth
-- Description: Ensure auth schema, credentials, and refresh_tokens tables exist in formal migrations

-- >>> UP >>>

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth.credentials (
  user_id BIGINT PRIMARY KEY REFERENCES core.users(id) ON DELETE CASCADE,
  password_hash TEXT NOT NULL,
  refresh_token_hash TEXT,
  last_login_at TIMESTAMPTZ,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth.refresh_tokens (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_refresh_tokens_user ON auth.refresh_tokens(user_id);

-- >>> DOWN >>>

DROP INDEX IF EXISTS auth.idx_auth_refresh_tokens_user;
DROP TABLE IF EXISTS auth.refresh_tokens CASCADE;
DROP TABLE IF EXISTS auth.credentials CASCADE;
