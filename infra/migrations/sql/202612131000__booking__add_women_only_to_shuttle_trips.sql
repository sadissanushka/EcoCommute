-- Migration: 202612131000__booking__add_women_only_to_shuttle_trips.sql
-- Schema: booking (Module 2 table, column used by Module 4's women-only safety rule)
-- Author: Amaraweera MTP (244015X)
-- Description: Marks a shuttle trip as women-only. booking-service refuses bookings, holds and
--              waitlist joins on such trips from users whose core.users.gender is not 'female'
--              (the same eligibility rule safety-service applies to the women-only preference).

-- >>> UP >>>
ALTER TABLE booking.shuttle_trips
  ADD COLUMN IF NOT EXISTS women_only BOOLEAN NOT NULL DEFAULT false;

-- >>> DOWN >>>
ALTER TABLE booking.shuttle_trips DROP COLUMN IF EXISTS women_only;
