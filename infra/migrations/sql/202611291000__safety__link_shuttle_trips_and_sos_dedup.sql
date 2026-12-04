-- Migration: 202611291000__safety__link_shuttle_trips_and_sos_dedup.sql
-- Schema: safety (touches core.trips, owned by Module 4 as the shared core schema)
-- Author: Amaraweera MTP (244015X)
-- Description: Bridges booking.shuttle_trips (Module 2) into the shared core.trips registry so
--              live tracking, anomaly logs and SOS events (all keyed on core.trips) work for
--              booked shuttle trips. Also guarantees at most one open SOS per user per trip.

-- >>> UP >>>
ALTER TABLE core.trips
  ADD COLUMN IF NOT EXISTS shuttle_trip_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'trips_shuttle_trip_id_fkey'
  ) THEN
    ALTER TABLE core.trips
      ADD CONSTRAINT trips_shuttle_trip_id_fkey
      FOREIGN KEY (shuttle_trip_id) REFERENCES booking.shuttle_trips(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_core_trips_shuttle_trip_id
  ON core.trips (shuttle_trip_id) WHERE shuttle_trip_id IS NOT NULL;

-- Collapse any duplicate open trip-bound SOS rows before adding the uniqueness guarantee.
UPDATE safety.sos_events s
SET status = 'resolved', resolved_at = now(), note = COALESCE(s.note, '') || ' [auto-closed duplicate]'
WHERE s.status = 'open' AND s.trip_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM safety.sos_events o
    WHERE o.status = 'open' AND o.user_id = s.user_id AND o.trip_id = s.trip_id AND o.id < s.id
  );

-- One open SOS per user per trip. Trip-less SOS rows are excluded: sos_events.trip_id is
-- ON DELETE SET NULL, so deleting a trip must never collide with another open event.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sos_open_per_user_trip
  ON safety.sos_events (user_id, trip_id) WHERE status = 'open' AND trip_id IS NOT NULL;

-- >>> DOWN >>>
DROP INDEX IF EXISTS safety.uq_sos_open_per_user_trip;
DROP INDEX IF EXISTS core.uq_core_trips_shuttle_trip_id;
ALTER TABLE core.trips DROP CONSTRAINT IF EXISTS trips_shuttle_trip_id_fkey;
ALTER TABLE core.trips DROP COLUMN IF EXISTS shuttle_trip_id;
