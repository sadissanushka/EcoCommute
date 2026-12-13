import { pool } from '../db/pool';
import { AuthUser } from '../types';

/**
 * Trip registry: every safety record (tracking point, anomaly, SOS) is keyed on core.trips.id.
 * Carpool trips live in core.trips directly. Shuttle trips are owned by the booking service
 * (booking.shuttle_trips), so they are mirrored into core.trips on first use and linked through
 * core.trips.shuttle_trip_id.
 */

export interface CoreTrip {
  id: number;
  kind: 'carpool' | 'shuttle';
  companyId: number | null;
  driverUserId: number | null;
  status: string;
  shuttleTripId: number | null;
}

function mapTrip(row: any): CoreTrip {
  return {
    id: Number(row.id),
    kind: row.kind,
    companyId: row.company_id === null ? null : Number(row.company_id),
    driverUserId: row.driver_user_id === null ? null : Number(row.driver_user_id),
    status: row.status,
    shuttleTripId: row.shuttle_trip_id === null ? null : Number(row.shuttle_trip_id),
  };
}

const TRIP_COLUMNS = 'id, kind, company_id, driver_user_id, status, shuttle_trip_id';

export async function getTrip(tripId: number): Promise<CoreTrip | null> {
  const res = await pool.query(`SELECT ${TRIP_COLUMNS} FROM core.trips WHERE id = $1`, [tripId]);
  return res.rows.length ? mapTrip(res.rows[0]) : null;
}

/**
 * Returns the core.trips row mirroring a booking shuttle trip, creating or refreshing it from
 * booking.shuttle_trips / shuttle_routes / drivers. Returns null if the shuttle trip does not exist.
 */
export async function resolveShuttleTrip(shuttleTripId: number): Promise<CoreTrip | null> {
  const res = await pool.query(
    `INSERT INTO core.trips (kind, company_id, driver_user_id, status, planned_start, shuttle_trip_id)
     SELECT 'shuttle', sr.company_id, d.user_id, st.status, st.depart_at, st.id
     FROM booking.shuttle_trips st
     JOIN booking.shuttle_routes sr ON sr.id = st.route_id
     LEFT JOIN booking.drivers d ON d.id = st.driver_id
     WHERE st.id = $1
     ON CONFLICT (shuttle_trip_id) WHERE shuttle_trip_id IS NOT NULL
     DO UPDATE SET driver_user_id = EXCLUDED.driver_user_id,
                   company_id = EXCLUDED.company_id,
                   status = CASE WHEN core.trips.status = 'completed' THEN core.trips.status ELSE EXCLUDED.status END
     RETURNING ${TRIP_COLUMNS}`,
    [shuttleTripId]
  );
  return res.rows.length ? mapTrip(res.rows[0]) : null;
}

/**
 * A user may see a trip's live data if they are its driver, a rider on it (carpool participant
 * or holder of a live booking for the linked shuttle trip), or an admin of the owning company.
 */
export async function canAccessTrip(trip: CoreTrip, user: AuthUser): Promise<boolean> {
  if (user.role === 'admin') return trip.companyId === user.companyId;
  if (trip.driverUserId === user.id) return true;

  const res = await pool.query(
    `SELECT 1 FROM core.trip_participants WHERE trip_id = $1 AND user_id = $2
     UNION ALL
     SELECT 1 FROM booking.bookings
       WHERE $3::bigint IS NOT NULL AND trip_id = $3 AND user_id = $2
         AND status IN ('held', 'confirmed')
     LIMIT 1`,
    [trip.id, user.id, trip.shuttleTripId]
  );
  return res.rows.length > 0;
}

export async function markTripCompleted(tripId: number): Promise<void> {
  await pool.query(
    `UPDATE core.trips SET status = 'completed', ended_at = COALESCE(ended_at, now())
     WHERE id = $1 AND status <> 'completed'`,
    [tripId]
  );
}
