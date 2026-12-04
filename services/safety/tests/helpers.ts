/**
 * Integration-test helpers. These tests run against the real PostgreSQL/PostGIS database
 * (DATABASE_URL) using the seeded Sysco LABS users, and create their own trip fixtures which
 * are deleted afterwards (ON DELETE CASCADE removes tracking points, anomalies and SOS rows).
 */
import jwt from 'jsonwebtoken';
import { config } from '../src/config';
import { pool } from '../src/db/pool';
import { UserRole } from '../src/types';

export const USERS = {
  admin: { id: 1, email: 'admin@syscolabs.com', role: 'admin' as UserRole },
  driver: { id: 3, email: 'driver2@syscolabs.com', role: 'driver' as UserRole },
  shuttleDriver: { id: 2, email: 'driver1@syscolabs.com', role: 'driver' as UserRole },
  rider: { id: 5, email: 'emp1@syscolabs.com', role: 'employee' as UserRole },
  outsider: { id: 6, email: 'emp2@syscolabs.com', role: 'employee' as UserRole },
  femaleRider: { id: 7, email: 'emp3@syscolabs.com', role: 'employee' as UserRole },
};
export const COMPANY_ID = 1;

export function tokenFor(u: { id: number; email: string; role: UserRole }, companyId = COMPANY_ID): string {
  return jwt.sign({ sub: String(u.id), userId: u.id, email: u.email, role: u.role, companyId }, config.jwtSecret, {
    expiresIn: '1h',
  });
}

/** Planned corridor fixture: Kaduwela -> Malabe -> Battaramulla -> Rajagiriya -> Colombo Fort ([lng, lat]). */
export const CORRIDOR: { lat: number; lng: number }[] = [
  { lng: 79.9832, lat: 6.9319 },
  { lng: 79.9547, lat: 6.9042 },
  { lng: 79.9234, lat: 6.8996 },
  { lng: 79.8967, lat: 6.9085 },
  { lng: 79.8428, lat: 6.9344 },
];

/** Creates an in-progress carpool trip driven by USERS.driver with USERS.rider as participant. */
export async function createCarpoolTrip(): Promise<number> {
  const res = await pool.query(
    `INSERT INTO core.trips (kind, company_id, driver_user_id, status, started_at)
     VALUES ('carpool', $1, $2, 'in_progress', now()) RETURNING id`,
    [COMPANY_ID, USERS.driver.id]
  );
  const tripId = Number(res.rows[0].id);
  await pool.query(
    `INSERT INTO core.trip_participants (trip_id, user_id, role) VALUES ($1, $2, 'driver'), ($1, $3, 'rider')`,
    [tripId, USERS.driver.id, USERS.rider.id]
  );
  return tripId;
}

export async function deleteTrips(...ids: number[]): Promise<void> {
  if (!ids.length) return;
  // SOS rows are ON DELETE SET NULL (kept as audit trail in production); fixtures remove them explicitly.
  await pool.query(`DELETE FROM safety.sos_events WHERE trip_id = ANY($1::bigint[])`, [ids]);
  await pool.query(`DELETE FROM core.trips WHERE id = ANY($1::bigint[])`, [ids]);
}
