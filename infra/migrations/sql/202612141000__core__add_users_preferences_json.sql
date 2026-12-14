-- Migration: 202612141000__core__add_users_preferences_json.sql
-- Schema: core
-- Author: Amaraweera MTP (244015X)
-- Description: auth-service GET/PATCH /auth/me read and merge core.users.preferences_json
--              (settings suite, 9521dac), but no migration created the column, so both routes
--              answered 500 "column u.preferences_json does not exist" on a fresh database.

-- >>> UP >>>
ALTER TABLE core.users
  ADD COLUMN IF NOT EXISTS preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb;

-- >>> DOWN >>>
ALTER TABLE core.users DROP COLUMN IF EXISTS preferences_json;
