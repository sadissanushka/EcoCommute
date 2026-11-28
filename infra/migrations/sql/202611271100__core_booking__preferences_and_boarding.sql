-- Migration: 202611271100__core_booking__preferences_and_boarding.sql
-- Schema: core, booking
-- Description: Add core.users.preferences_json, booking.bookings.boarded_at, and boarded/completed booking statuses

-- >>> UP >>>

ALTER TABLE core.users
  ADD COLUMN IF NOT EXISTS preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE booking.bookings
  ADD COLUMN IF NOT EXISTS boarded_at TIMESTAMPTZ;

ALTER TABLE booking.bookings
  DROP CONSTRAINT IF EXISTS bookings_status_check;

ALTER TABLE booking.bookings
  ADD CONSTRAINT bookings_status_check
  CHECK (status IN ('held', 'confirmed', 'boarded', 'completed', 'cancelled', 'waitlisted', 'no_show'));

-- >>> DOWN >>>

ALTER TABLE booking.bookings
  DROP CONSTRAINT IF EXISTS bookings_status_check;

ALTER TABLE booking.bookings
  ADD CONSTRAINT bookings_status_check
  CHECK (status IN ('held', 'confirmed', 'cancelled', 'waitlisted', 'no_show'));

ALTER TABLE booking.bookings
  DROP COLUMN IF EXISTS boarded_at;

ALTER TABLE core.users
  DROP COLUMN IF EXISTS preferences_json;
