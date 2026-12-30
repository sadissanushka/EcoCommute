-- >>> UP >>>
ALTER TABLE core.trips ADD COLUMN IF NOT EXISTS shuttle_trip_id BIGINT UNIQUE REFERENCES booking.shuttle_trips(id) ON DELETE SET NULL;
ALTER TABLE safety.route_boundaries ADD COLUMN IF NOT EXISTS detector_state JSONB;
ALTER TABLE safety.sos_events
  ADD COLUMN IF NOT EXISTS company_id BIGINT REFERENCES core.companies(id),
  ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS acknowledged_by BIGINT REFERENCES core.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS resolution_note TEXT;
UPDATE safety.sos_events e SET company_id = CASE WHEN e.trip_id IS NULL THEN u.company_id
  ELSE (SELECT company_id FROM core.trips WHERE id=e.trip_id) END
FROM core.users u WHERE u.id=e.user_id AND e.company_id IS NULL;
ALTER TABLE safety.anomaly_log DROP CONSTRAINT IF EXISTS anomaly_log_level_check;
ALTER TABLE safety.anomaly_log ADD CONSTRAINT anomaly_log_level_check
  CHECK (level IN ('normal','warning','admin_alert','auto_sos','stall','trip_end'));
CREATE INDEX IF NOT EXISTS idx_sos_company_time ON safety.sos_events(company_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_anomaly_trip_recent ON safety.anomaly_log(trip_id,id DESC);
-- Migration-only CI does not run docker/initdb.sql. Bootstrap its existing routing schema
-- only where missing. DOWN leaves shared tables and any bookings intact.
CREATE TABLE IF NOT EXISTS ride_offers (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  origin GEOMETRY(Point, 4326) NOT NULL,
  destination GEOMETRY(Point, 4326) NOT NULL,
  time_window_start TIMESTAMPTZ,
  time_window_end TIMESTAMPTZ,
  recurring BOOLEAN DEFAULT false,
  women_only BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ride_offers_origin ON ride_offers USING GIST(origin);
CREATE INDEX IF NOT EXISTS idx_ride_offers_destination ON ride_offers USING GIST(destination);

CREATE TABLE IF NOT EXISTS ride_requests (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  origin GEOMETRY(Point, 4326) NOT NULL,
  destination GEOMETRY(Point, 4326) NOT NULL,
  time_window_start TIMESTAMPTZ,
  time_window_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ride_requests_origin ON ride_requests USING GIST(origin);
CREATE INDEX IF NOT EXISTS idx_ride_requests_destination ON ride_requests USING GIST(destination);

CREATE TABLE IF NOT EXISTS matches (
  id BIGSERIAL PRIMARY KEY,
  offer_id BIGINT REFERENCES ride_offers(id) ON DELETE CASCADE,
  request_id BIGINT REFERENCES ride_requests(id) ON DELETE CASCADE,
  overlap_pct FLOAT,
  detour_added_m FLOAT,
  status TEXT DEFAULT 'proposed',          -- proposed | confirmed | rejected
  created_at TIMESTAMPTZ DEFAULT now()
);


ALTER TABLE IF EXISTS ride_offers ADD COLUMN IF NOT EXISTS seats_available INT NOT NULL DEFAULT 3;
ALTER TABLE IF EXISTS ride_requests ADD COLUMN IF NOT EXISTS seats_needed INT NOT NULL DEFAULT 1;
ALTER TABLE IF EXISTS ride_requests ADD COLUMN IF NOT EXISTS women_only BOOLEAN NOT NULL DEFAULT false;
-- >>> DOWN >>>
ALTER TABLE core.trips DROP COLUMN IF EXISTS shuttle_trip_id;
ALTER TABLE IF EXISTS ride_offers DROP COLUMN seats_available;
ALTER TABLE IF EXISTS ride_requests DROP COLUMN seats_needed;
ALTER TABLE IF EXISTS ride_requests DROP COLUMN IF EXISTS women_only;
DROP INDEX IF EXISTS safety.idx_anomaly_trip_recent;
DROP INDEX IF EXISTS safety.idx_sos_company_time;
ALTER TABLE safety.anomaly_log DROP CONSTRAINT anomaly_log_level_check;
-- Keep recorded recoveries intact during rollback.
ALTER TABLE safety.anomaly_log ADD CONSTRAINT anomaly_log_level_check
  CHECK (level IN ('warning','admin_alert','auto_sos','stall','trip_end')) NOT VALID;
ALTER TABLE safety.sos_events DROP COLUMN resolution_note, DROP COLUMN acknowledged_by,
  DROP COLUMN acknowledged_at, DROP COLUMN company_id;
ALTER TABLE safety.route_boundaries DROP COLUMN detector_state;
