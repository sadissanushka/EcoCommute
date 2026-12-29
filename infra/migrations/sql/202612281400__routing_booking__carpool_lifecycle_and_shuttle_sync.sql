-- Migration: 202612281400__routing_booking__carpool_lifecycle_and_shuttle_sync.sql
-- Description: Enrich carpool ride_offers, ride_requests, and matches with full trip lifecycle metadata,
--              backfill core.trips for all shuttle_trips, advance core.trips sequence to avoid ID collisions,
--              and refresh expired demo shuttle schedules so upcoming departures are active.

-- >>> UP >>>

-- 0. Ensure routing-engine PostGIS tables exist when running versioned migrations on a clean DB (e.g. CI)
CREATE TABLE IF NOT EXISTS public.road_nodes (
  id BIGINT PRIMARY KEY,
  geom GEOMETRY(Point, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_road_nodes_geom ON public.road_nodes USING GIST(geom);

CREATE TABLE IF NOT EXISTS public.road_edges (
  id BIGSERIAL PRIMARY KEY,
  source BIGINT NOT NULL REFERENCES public.road_nodes(id) ON DELETE CASCADE,
  target BIGINT NOT NULL REFERENCES public.road_nodes(id) ON DELETE CASCADE,
  distance_m FLOAT NOT NULL,
  speed_kmh FLOAT NOT NULL DEFAULT 40.0,
  is_oneway BOOLEAN NOT NULL DEFAULT false,
  geom GEOMETRY(LineString, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_road_edges_source ON public.road_edges(source);
CREATE INDEX IF NOT EXISTS idx_road_edges_target ON public.road_edges(target);
CREATE INDEX IF NOT EXISTS idx_road_edges_geom ON public.road_edges USING GIST(geom);

CREATE TABLE IF NOT EXISTS public.ride_offers (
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
CREATE INDEX IF NOT EXISTS idx_ride_offers_origin ON public.ride_offers USING GIST(origin);
CREATE INDEX IF NOT EXISTS idx_ride_offers_destination ON public.ride_offers USING GIST(destination);

CREATE TABLE IF NOT EXISTS public.ride_requests (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  origin GEOMETRY(Point, 4326) NOT NULL,
  destination GEOMETRY(Point, 4326) NOT NULL,
  time_window_start TIMESTAMPTZ,
  time_window_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ride_requests_origin ON public.ride_requests USING GIST(origin);
CREATE INDEX IF NOT EXISTS idx_ride_requests_destination ON public.ride_requests USING GIST(destination);

CREATE TABLE IF NOT EXISTS public.matches (
  id BIGSERIAL PRIMARY KEY,
  offer_id BIGINT REFERENCES public.ride_offers(id) ON DELETE CASCADE,
  request_id BIGINT REFERENCES public.ride_requests(id) ON DELETE CASCADE,
  overlap_pct FLOAT,
  detour_added_m FLOAT,
  status TEXT DEFAULT 'proposed',
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 1. Enrich ride_offers with carpool metadata and linked core.trips ID
ALTER TABLE public.ride_offers
  ADD COLUMN IF NOT EXISTS user_name TEXT,
  ADD COLUMN IF NOT EXISTS origin_name TEXT,
  ADD COLUMN IF NOT EXISTS destination_name TEXT,
  ADD COLUMN IF NOT EXISTS time_label TEXT,
  ADD COLUMN IF NOT EXISTS seats_available INT NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS seats_total INT NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS vehicle TEXT,
  ADD COLUMN IF NOT EXISTS trip_id BIGINT REFERENCES core.trips(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';

CREATE INDEX IF NOT EXISTS idx_ride_offers_trip_id ON public.ride_offers(trip_id);
CREATE INDEX IF NOT EXISTS idx_ride_offers_user_id ON public.ride_offers(user_id);

-- 2. Enrich ride_requests with commuter metadata
ALTER TABLE public.ride_requests
  ADD COLUMN IF NOT EXISTS user_name TEXT,
  ADD COLUMN IF NOT EXISTS origin_name TEXT,
  ADD COLUMN IF NOT EXISTS destination_name TEXT,
  ADD COLUMN IF NOT EXISTS time_label TEXT,
  ADD COLUMN IF NOT EXISTS women_only BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS seats_needed INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';

CREATE INDEX IF NOT EXISTS idx_ride_requests_user_id ON public.ride_requests(user_id);

-- 3. Enrich matches table with trip_id and unique pairing constraint
ALTER TABLE public.matches
  ADD COLUMN IF NOT EXISTS trip_id BIGINT REFERENCES core.trips(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS direct_distance_m FLOAT,
  ADD COLUMN IF NOT EXISTS co2_saved_kg FLOAT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_matches_offer_request ON public.matches(offer_id, request_id);

-- 4. Backfill core.trips for every existing booking.shuttle_trips row (Contract C4 shared identity)
INSERT INTO core.trips (id, kind, company_id, driver_user_id, status, planned_start)
SELECT
  st.id,
  'shuttle',
  COALESCE(sr.company_id, 1),
  d.user_id,
  st.status,
  st.depart_at
FROM booking.shuttle_trips st
JOIN booking.shuttle_routes sr ON sr.id = st.route_id
LEFT JOIN booking.drivers d ON d.id = st.driver_id
ON CONFLICT (id) DO UPDATE SET
  driver_user_id = COALESCE(EXCLUDED.driver_user_id, core.trips.driver_user_id),
  planned_start = EXCLUDED.planned_start;

-- Sync driver participants into core.trip_participants for shuttle trips
INSERT INTO core.trip_participants (trip_id, user_id, role)
SELECT st.id, d.user_id, 'driver'
FROM booking.shuttle_trips st
JOIN booking.drivers d ON d.id = st.driver_id
WHERE d.user_id IS NOT NULL
ON CONFLICT (trip_id, user_id) DO NOTHING;

-- Sync active booked passengers into core.trip_participants
INSERT INTO core.trip_participants (trip_id, user_id, role)
SELECT b.trip_id, b.user_id, 'rider'
FROM booking.bookings b
WHERE b.status IN ('confirmed', 'boarded')
ON CONFLICT (trip_id, user_id) DO NOTHING;

-- 5. Advance core.trips_id_seq past any shuttle_trips IDs (reserve >= 1000 for new carpool trips / unified sequence)
SELECT setval(
  'core.trips_id_seq',
  GREATEST(
    1000,
    COALESCE((SELECT MAX(id) FROM core.trips), 0),
    COALESCE((SELECT MAX(id) FROM booking.shuttle_trips), 0)
  )
);

-- 6. Roll forward expired scheduled shuttle_trips (id 1..10) if their booking_cutoff_at is in the past
UPDATE booking.shuttle_trips
SET
  depart_at = now() + ((id * 2) || ' hours')::interval,
  arrive_at = now() + ((id * 2 + 1) || ' hours')::interval + interval '15 minutes',
  booking_cutoff_at = now() + ((id * 2) || ' hours')::interval - interval '30 minutes',
  status = CASE WHEN status IN ('cancelled', 'completed') THEN 'scheduled' ELSE status END
WHERE id BETWEEN 1 AND 10
  AND booking_cutoff_at <= now();

-- >>> DOWN >>>
DROP INDEX IF EXISTS uq_matches_offer_request;
ALTER TABLE public.matches
  DROP COLUMN IF EXISTS co2_saved_kg,
  DROP COLUMN IF EXISTS direct_distance_m,
  DROP COLUMN IF EXISTS trip_id;
ALTER TABLE public.ride_requests
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS seats_needed,
  DROP COLUMN IF EXISTS women_only,
  DROP COLUMN IF EXISTS time_label,
  DROP COLUMN IF EXISTS destination_name,
  DROP COLUMN IF EXISTS origin_name,
  DROP COLUMN IF EXISTS user_name;
ALTER TABLE public.ride_offers
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS trip_id,
  DROP COLUMN IF EXISTS vehicle,
  DROP COLUMN IF EXISTS seats_total,
  DROP COLUMN IF EXISTS seats_available,
  DROP COLUMN IF EXISTS time_label,
  DROP COLUMN IF EXISTS destination_name,
  DROP COLUMN IF EXISTS origin_name,
  DROP COLUMN IF EXISTS user_name;
