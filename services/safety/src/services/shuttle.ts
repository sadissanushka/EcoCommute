import { transaction } from '../db/transaction';
import { AuthUser } from '../types';

// Booking and core use independent sequences. Serialize first use on the booking row.
export function resolveShuttle(id: number, user: AuthUser) {
  return transaction(async (db) => {
    const {
      rows: [trip],
    } = await db.query(
      `SELECT st.status,st.depart_at,d.user_id FROM booking.shuttle_trips st
 JOIN booking.shuttle_routes sr ON sr.id=st.route_id LEFT JOIN booking.drivers d ON d.id=st.driver_id
 JOIN core.users u ON u.id=$2 AND u.corporate_verified AND u.company_id=sr.company_id
 WHERE st.id=$1 AND sr.company_id=$3 AND (u.role='admin' OR d.user_id=u.id
 OR EXISTS(SELECT FROM booking.bookings b WHERE b.trip_id=st.id AND b.user_id=u.id AND b.status IN ('confirmed','boarded'))
 OR EXISTS(SELECT FROM core.trips t JOIN core.trip_participants p ON p.trip_id=t.id
 WHERE t.kind='shuttle' AND t.company_id=sr.company_id AND coalesce(t.shuttle_trip_id,t.id)=st.id AND p.user_id=u.id))
 FOR UPDATE OF st`,
      [id, user.id, user.companyId]
    );
    if (!trip) return null;
    const existing = await db.query(
      `SELECT id FROM core.trips WHERE kind='shuttle' AND company_id=$2
 AND (shuttle_trip_id=$1 OR (shuttle_trip_id IS NULL AND id=$1 AND driver_user_id=$3))
 ORDER BY shuttle_trip_id NULLS LAST LIMIT 1`,
      [id, user.companyId, trip.user_id]
    );
    if (existing.rowCount) {
      const key = existing.rows[0].id;
      await db.query('UPDATE core.trips SET shuttle_trip_id=$1,driver_user_id=$3 WHERE id=$2', [
        id,
        key,
        trip.user_id,
      ]);
      return Number(key);
    }
    const result = await db.query(
      `INSERT INTO core.trips(kind,company_id,driver_user_id,status,planned_start,shuttle_trip_id)
 VALUES('shuttle',$1,$2,$3,$4,$5) RETURNING id`,
      [user.companyId, trip.user_id, trip.status, trip.depart_at, id]
    );
    return Number(result.rows[0].id);
  });
}
