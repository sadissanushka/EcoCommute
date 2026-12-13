import { pool } from '../db/pool';

export type WomenOnlyDecision = 'open_trip' | 'eligible' | 'not_eligible' | 'trip_not_found';

/**
 * Module 4 women-only rule for shuttle trips. A trip flagged booking.shuttle_trips.women_only may
 * only be booked by users whose core.users.gender is 'female', the same eligibility rule
 * safety-service applies to the women-only matching preference.
 */
export async function womenOnlyDecision(tripId: number, userId: number): Promise<WomenOnlyDecision> {
  const result = await pool.query(
    `SELECT st.women_only, (SELECT u.gender FROM core.users u WHERE u.id = $2) AS gender
     FROM booking.shuttle_trips st
     WHERE st.id = $1`,
    [tripId, userId]
  );
  if (result.rows.length === 0) return 'trip_not_found';
  if (result.rows[0].women_only !== true) return 'open_trip';
  return result.rows[0].gender === 'female' ? 'eligible' : 'not_eligible';
}
