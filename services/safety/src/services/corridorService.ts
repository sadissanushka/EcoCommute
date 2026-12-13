import { pool } from '../db/pool';

/**
 * Planned-route corridors (safety.route_boundaries). Module 1 (routing engine) or a shuttle
 * operator publishes the planned polyline; the anomaly detector measures every GPS point
 * against it. There is deliberately no fallback geometry: a trip without a published corridor
 * has route-deviation detection switched off and the API says so.
 */

export interface Corridor {
  tripId: number;
  coordinates: [number, number][]; // [lng, lat] (GeoJSON order)
  mildThresholdM: number;
  severeThresholdM: number;
  lengthM: number;
}

const cache = new Map<number, Corridor | null>();

export async function getCorridor(tripId: number): Promise<Corridor | null> {
  if (cache.has(tripId)) return cache.get(tripId)!;
  const res = await pool.query(
    `SELECT ST_AsGeoJSON(geom)::jsonb AS geojson, mild_threshold_m, severe_threshold_m,
            ST_Length(geom::geography) AS length_m
     FROM safety.route_boundaries WHERE trip_id = $1`,
    [tripId]
  );
  const corridor: Corridor | null = res.rows.length
    ? {
        tripId,
        coordinates: res.rows[0].geojson.coordinates,
        mildThresholdM: res.rows[0].mild_threshold_m,
        severeThresholdM: res.rows[0].severe_threshold_m,
        lengthM: Math.round(Number(res.rows[0].length_m)),
      }
    : null;
  cache.set(tripId, corridor);
  return corridor;
}

export async function publishCorridor(params: {
  tripId: number;
  coordinates: { lat: number; lng: number }[];
  mildThresholdM?: number;
  severeThresholdM?: number;
}): Promise<Corridor> {
  const { tripId, coordinates } = params;
  const lineGeoJson = JSON.stringify({
    type: 'LineString',
    coordinates: coordinates.map((c) => [c.lng, c.lat]),
  });
  await pool.query(
    `INSERT INTO safety.route_boundaries (trip_id, geom, mild_threshold_m, severe_threshold_m)
     VALUES ($1, ST_SetSRID(ST_GeomFromGeoJSON($2), 4326), COALESCE($3, 250), COALESCE($4, 1000))
     ON CONFLICT (trip_id) DO UPDATE
       SET geom = EXCLUDED.geom,
           mild_threshold_m = COALESCE($3, safety.route_boundaries.mild_threshold_m),
           severe_threshold_m = COALESCE($4, safety.route_boundaries.severe_threshold_m),
           created_at = now()`,
    [tripId, lineGeoJson, params.mildThresholdM ?? null, params.severeThresholdM ?? null]
  );
  cache.delete(tripId);
  const corridor = await getCorridor(tripId);
  return corridor!;
}

export function invalidateCorridor(tripId: number): void {
  cache.delete(tripId);
}
