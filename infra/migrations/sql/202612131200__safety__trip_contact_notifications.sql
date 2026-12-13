-- Migration: 202612131200__safety__trip_contact_notifications.sql
-- Schema: safety
-- Author: Amaraweera MTP (244015X)
-- Description: Opt-in trip sharing with the emergency contact (Module 4). When enabled, the
--              contact is emailed when the user starts streaming a trip and again when the trip
--              is completed. trip_contact_notifications records each sent email, so every notice
--              goes out exactly once per (trip, user, kind) across restarts and replicas.

-- >>> UP >>>
ALTER TABLE safety.safety_preferences
  ADD COLUMN IF NOT EXISTS share_trips_with_contact BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS safety.trip_contact_notifications (
  trip_id BIGINT NOT NULL REFERENCES core.trips(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'end')),
  contact_email TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (trip_id, user_id, kind)
);

-- >>> DOWN >>>
DROP TABLE IF EXISTS safety.trip_contact_notifications;
ALTER TABLE safety.safety_preferences DROP COLUMN IF EXISTS share_trips_with_contact;
