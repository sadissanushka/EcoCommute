import { pool } from '../db/pool';
import { mailerService } from './mailer';
import { CoreTrip } from './tripRegistry';
import { AuthUser } from '../types';

/**
 * Opt-in trip sharing with the emergency contact (Module 4).
 *
 *  - START: the first accepted GPS fix a user streams on a trip emails their contact that the
 *           trip has started (route, vehicle and planned arrival from the real booking rows).
 *  - END:   once the trip is completed (detector trip_end, or the booking marked it completed),
 *           every contact that received a start notice gets an arrival notice. Driven by the
 *           periodic sweep, so it also covers trips completed outside this service.
 *
 * Only users with safety_preferences.share_trips_with_contact = true and a contact email are
 * notified. Each notice is claimed in safety.trip_contact_notifications before sending, so it goes
 * out once per (trip, user, kind) across restarts and replicas; a failed send releases the claim
 * so it is retried.
 */

/** (trip,user) pairs already checked for a start notice in this process, to skip the DB per fix. */
const startChecked = new Map<string, number>();
/** After a failed send, do not retry the start notice for this long. */
const START_RETRY_MS = 60_000;
const START_CHECK_TTL_MS = 12 * 60 * 60 * 1000;

const TRIP_CONTEXT_SQL = `
  SELECT u.full_name, p.emergency_contact_email, p.emergency_contact_name,
         t.kind, st.depart_at, st.arrive_at, sr.name AS route_name, sr.origin_name, sr.destination_name,
         v.plate_no, du.full_name AS driver_name
  FROM core.users u
  JOIN safety.safety_preferences p
    ON p.user_id = u.id AND p.share_trips_with_contact AND p.emergency_contact_email IS NOT NULL
  JOIN core.trips t ON t.id = $1
  LEFT JOIN booking.shuttle_trips st ON st.id = t.shuttle_trip_id
  LEFT JOIN booking.shuttle_routes sr ON sr.id = st.route_id
  LEFT JOIN booking.vehicles v ON v.id = st.vehicle_id
  LEFT JOIN core.users du ON du.id = t.driver_user_id AND du.id <> u.id
  WHERE u.id = $2`;

const fmt = (d: Date | string | null) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : null);

/** Plain-text description of the trip for the contact email. */
export function describeTrip(tripId: number, row: any): string {
  const lines: string[] = [];
  if (row.route_name) lines.push(`Route: ${row.route_name}${row.origin_name ? ` (${row.origin_name} → ${row.destination_name})` : ''}`);
  else lines.push(`${row.kind === 'carpool' ? 'Carpool' : 'Shuttle'} trip #${tripId}`);
  if (row.plate_no) lines.push(`Vehicle: ${row.plate_no}`);
  if (row.driver_name) lines.push(`Driver: ${row.driver_name}`);
  if (row.arrive_at) lines.push(`Planned arrival: ${fmt(row.arrive_at)}`);
  return lines.join('\n');
}

async function claim(tripId: number, userId: number, kind: 'start' | 'end', email: string): Promise<boolean> {
  const res = await pool.query(
    `INSERT INTO safety.trip_contact_notifications (trip_id, user_id, kind, contact_email)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING 1`,
    [tripId, userId, kind, email]
  );
  return res.rows.length > 0;
}

async function release(tripId: number, userId: number, kind: 'start' | 'end'): Promise<void> {
  await pool.query(`DELETE FROM safety.trip_contact_notifications WHERE trip_id = $1 AND user_id = $2 AND kind = $3`, [
    tripId,
    userId,
    kind,
  ]);
}

/**
 * Sends the start notice for (trip, user) if the user opted in and it was not sent yet.
 * Returns true when an email was sent by this call.
 */
export async function notifyTripStart(trip: Pick<CoreTrip, 'id'>, user: Pick<AuthUser, 'id'>): Promise<boolean> {
  const ctx = await pool.query(TRIP_CONTEXT_SQL, [trip.id, user.id]);
  if (!ctx.rows.length) return false;
  const row = ctx.rows[0];
  if (!(await claim(trip.id, user.id, 'start', row.emergency_contact_email))) return false;
  try {
    await mailerService.sendMail({
      to: row.emergency_contact_email,
      subject: `${row.full_name} has started a trip on EcoCommute`,
      text:
        `Hello ${row.emergency_contact_name || ''},\n\n` +
        `${row.full_name} started a trip at ${fmt(new Date())} and asked us to keep you informed.\n` +
        `${describeTrip(trip.id, row)}\n\n` +
        `You will get another email when the trip is completed. If they raise an SOS you will be alerted ` +
        `immediately, together with their company's safety coordinators.`,
    });
    return true;
  } catch (err) {
    await release(trip.id, user.id, 'start');
    throw err;
  }
}

/**
 * Called for every accepted fix. Checks each (trip, user) once per process (or again after a
 * failed send), so the per-fix cost is a map lookup.
 */
export function onTrackedFix(trip: Pick<CoreTrip, 'id'>, user: Pick<AuthUser, 'id'>, nowMs = Date.now()): void {
  const k = `${trip.id}:${user.id}`;
  const until = startChecked.get(k);
  if (until !== undefined && until > nowMs) return;
  startChecked.set(k, nowMs + START_CHECK_TTL_MS);
  if (startChecked.size > 5000) {
    for (const [key, exp] of startChecked) if (exp <= nowMs) startChecked.delete(key);
  }
  notifyTripStart(trip, user).catch((err) => {
    startChecked.set(k, nowMs + START_RETRY_MS);
    console.error(`[TripNotifier] Start notice failed for trip ${trip.id} user ${user.id}:`, err.message);
  });
}

/** Test hook: forget which (trip,user) pairs were checked. */
export function resetStartChecks(): void {
  startChecked.clear();
}

/**
 * Sends arrival notices for completed trips whose start notice went out and whose end notice has
 * not. Returns the number of emails sent.
 */
export async function sendDueTripEndNotices(opts: { tripIds?: number[] } = {}): Promise<number> {
  const due = await pool.query(
    `SELECT n.trip_id, n.user_id, n.contact_email, u.full_name, p.emergency_contact_name,
            COALESCE(t.ended_at, now()) AS ended_at
     FROM safety.trip_contact_notifications n
     JOIN core.trips t ON t.id = n.trip_id
     LEFT JOIN booking.shuttle_trips st ON st.id = t.shuttle_trip_id
     JOIN core.users u ON u.id = n.user_id
     LEFT JOIN safety.safety_preferences p ON p.user_id = n.user_id
     WHERE n.kind = 'start'
       AND (t.status = 'completed' OR st.status = 'completed')
       AND ($1::bigint[] IS NULL OR n.trip_id = ANY($1::bigint[]))
       AND NOT EXISTS (
         SELECT 1 FROM safety.trip_contact_notifications e
         WHERE e.trip_id = n.trip_id AND e.user_id = n.user_id AND e.kind = 'end')`,
    [opts.tripIds && opts.tripIds.length ? opts.tripIds : null]
  );

  let sent = 0;
  for (const r of due.rows) {
    const tripId = Number(r.trip_id);
    const userId = Number(r.user_id);
    // The arrival notice goes to the same address that was told the trip started.
    if (!(await claim(tripId, userId, 'end', r.contact_email))) continue;
    try {
      await mailerService.sendMail({
        to: r.contact_email,
        subject: `${r.full_name} has completed their trip on EcoCommute`,
        text:
          `Hello ${r.emergency_contact_name || ''},\n\n` +
          `The trip ${r.full_name} started earlier (trip #${tripId}) was completed at ${fmt(r.ended_at)}.\n\n` +
          `No further trip emails will be sent for this journey.`,
      });
      sent++;
    } catch (err: any) {
      await release(tripId, userId, 'end');
      console.error(`[TripNotifier] End notice failed for trip ${tripId} user ${userId}:`, err.message);
    }
  }
  return sent;
}
