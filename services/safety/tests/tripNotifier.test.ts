import http from 'http';
import { WebSocket } from 'ws';
import { server } from '../src/server';
import { pool } from '../src/db/pool';
import { mailerService, EmailOptions } from '../src/services/mailer';
import { resolveShuttleTrip } from '../src/services/tripRegistry';
import { notifyTripStart, resetStartChecks, sendDueTripEndNotices } from '../src/services/tripNotifier';
import { USERS, createCarpoolTrip, deleteTrips, tokenFor } from './helpers';

/**
 * Opt-in trip start / completion emails to the emergency contact, against the real database.
 * The mailer is the only thing stubbed (to capture messages); preference rows of the users touched
 * here are snapshotted and restored.
 */
describe('Trip sharing with the emergency contact', () => {
  const rider = USERS.rider; // opts in
  const driver = USERS.driver; // does not opt in
  const CONTACT = 'trip.contact@example.org';
  const mails: EmailOptions[] = [];
  const sendMail = jest.spyOn(mailerService, 'sendMail');
  let snapshot: any[] = [];
  const coreTrips: number[] = [];
  let clonedShuttleTrip: number | null = null;

  beforeAll(async () => {
    sendMail.mockImplementation(async (o) => {
      mails.push(o);
    });
    snapshot = (
      await pool.query(`SELECT * FROM safety.safety_preferences WHERE user_id = ANY($1::bigint[])`, [[rider.id, driver.id]])
    ).rows;
    await pool.query(`DELETE FROM safety.safety_preferences WHERE user_id = ANY($1::bigint[])`, [[rider.id, driver.id]]);
    await pool.query(
      `INSERT INTO safety.safety_preferences (user_id, emergency_contact_name, emergency_contact_email, share_trips_with_contact)
       VALUES ($1, 'Amma', $2, true), ($3, 'Partner', 'driver.contact@example.org', false)`,
      [rider.id, CONTACT, driver.id]
    );
  });

  afterAll(async () => {
    await deleteTrips(...coreTrips);
    if (clonedShuttleTrip) await pool.query(`DELETE FROM booking.shuttle_trips WHERE id = $1`, [clonedShuttleTrip]);
    await pool.query(`DELETE FROM safety.safety_preferences WHERE user_id = ANY($1::bigint[])`, [[rider.id, driver.id]]);
    for (const r of snapshot) {
      await pool.query(
        `INSERT INTO safety.safety_preferences
           (user_id, women_only, emergency_contact_name, emergency_contact_phone, emergency_contact_email,
            share_trips_with_contact, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [r.user_id, r.women_only, r.emergency_contact_name, r.emergency_contact_phone, r.emergency_contact_email,
          r.share_trips_with_contact, r.updated_at]
      );
    }
    sendMail.mockRestore();
    await pool.end();
  });

  beforeEach(() => {
    mails.length = 0;
  });

  const newTrip = async () => {
    const id = await createCarpoolTrip();
    coreTrips.push(id);
    return id;
  };

  it('emails nobody for a user who has not opted in', async () => {
    const tripId = await newTrip();
    expect(await notifyTripStart({ id: tripId }, driver)).toBe(false);
    expect(mails).toHaveLength(0);
  });

  it('sends the start notice once, with the real trip details', async () => {
    const tripId = await newTrip();
    expect(await notifyTripStart({ id: tripId }, rider)).toBe(true);
    expect(await notifyTripStart({ id: tripId }, rider)).toBe(false);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(CONTACT);
    expect(mails[0].subject).toMatch(/has started a trip/);
    expect(mails[0].text).toContain(`Carpool trip #${tripId}`);
    const driverName = (await pool.query(`SELECT full_name FROM core.users WHERE id = $1`, [driver.id])).rows[0].full_name;
    expect(mails[0].text).toContain(`Driver: ${driverName}`);
  });

  it('releases the claim when sending fails, so the notice is retried', async () => {
    const tripId = await newTrip();
    sendMail.mockRejectedValueOnce(new Error('SMTP down'));
    await expect(notifyTripStart({ id: tripId }, rider)).rejects.toThrow('SMTP down');
    const rows = await pool.query(`SELECT 1 FROM safety.trip_contact_notifications WHERE trip_id = $1`, [tripId]);
    expect(rows.rows).toHaveLength(0);
    expect(await notifyTripStart({ id: tripId }, rider)).toBe(true);
  });

  it('sends the completion notice once the trip is completed, to the same address, once', async () => {
    const tripId = await newTrip();
    await notifyTripStart({ id: tripId }, rider);
    mails.length = 0;

    expect(await sendDueTripEndNotices({ tripIds: [tripId] })).toBe(0); // still in progress

    // The contact address changes mid-trip: the arrival notice still goes to whoever got the start notice.
    await pool.query(`UPDATE safety.safety_preferences SET emergency_contact_email = 'new@example.org' WHERE user_id = $1`, [rider.id]);
    await pool.query(`UPDATE core.trips SET status = 'completed', ended_at = now() WHERE id = $1`, [tripId]);
    expect(await sendDueTripEndNotices({ tripIds: [tripId] })).toBe(1);
    expect(mails[0].to).toBe(CONTACT);
    expect(mails[0].subject).toMatch(/has completed their trip/);
    expect(await sendDueTripEndNotices({ tripIds: [tripId] })).toBe(0);
    await pool.query(`UPDATE safety.safety_preferences SET emergency_contact_email = $2 WHERE user_id = $1`, [rider.id, CONTACT]);
  });

  it('describes a shuttle trip from the booking rows and closes it when the booking completes', async () => {
    const st = await pool.query(
      `INSERT INTO booking.shuttle_trips (route_id, vehicle_id, driver_id, depart_at, arrive_at, booking_cutoff_at)
       SELECT route_id, vehicle_id, driver_id, now(), now() + interval '1 hour', now() - interval '1 hour'
       FROM booking.shuttle_trips WHERE id = 1 RETURNING id`
    );
    clonedShuttleTrip = Number(st.rows[0].id);
    const trip = (await resolveShuttleTrip(clonedShuttleTrip))!;
    coreTrips.push(trip.id);
    const ref = (
      await pool.query(
        `SELECT sr.name, v.plate_no FROM booking.shuttle_trips st
         JOIN booking.shuttle_routes sr ON sr.id = st.route_id JOIN booking.vehicles v ON v.id = st.vehicle_id
         WHERE st.id = $1`,
        [clonedShuttleTrip]
      )
    ).rows[0];

    expect(await notifyTripStart(trip, rider)).toBe(true);
    expect(mails[0].text).toContain(`Route: ${ref.name}`);
    expect(mails[0].text).toContain(`Vehicle: ${ref.plate_no}`);
    expect(mails[0].text).toMatch(/Planned arrival: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);

    await pool.query(`UPDATE booking.shuttle_trips SET status = 'completed' WHERE id = $1`, [clonedShuttleTrip]);
    expect(await sendDueTripEndNotices({ tripIds: [trip.id] })).toBe(1);
  });

  it('streaming the first fix over the WebSocket sends the start notice', async () => {
    const tripId = await newTrip();
    resetStartChecks();
    const srv: http.Server = server.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const ws = new WebSocket(`ws://localhost:${(srv.address() as any).port}/ws`, [`bearer.${tokenFor(rider)}`]);
    try {
      const inbox: any[] = [];
      ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
      await new Promise((res, rej) => (ws.once('open', res), ws.once('error', rej)));
      ws.send(JSON.stringify({ v: 1, type: 'join', tripId }));
      for (let i = 0; i < 50 && !inbox.some((m) => m.type === 'joined'); i++) await new Promise((r) => setTimeout(r, 20));
      const fix = { v: 1, type: 'location', tripId, lat: 6.9042, lng: 79.9547, accuracy: 5 };
      ws.send(JSON.stringify({ ...fix, recordedAt: new Date().toISOString() }));
      ws.send(JSON.stringify({ ...fix, recordedAt: new Date(Date.now() + 1000).toISOString() }));
      for (let i = 0; i < 100 && mails.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 100));
      expect(mails.filter((m) => m.to === CONTACT)).toHaveLength(1);
      const sent = await pool.query(
        `SELECT kind, contact_email FROM safety.trip_contact_notifications WHERE trip_id = $1 AND user_id = $2`,
        [tripId, rider.id]
      );
      expect(sent.rows).toEqual([{ kind: 'start', contact_email: CONTACT }]);
    } finally {
      ws.close();
      await new Promise((r) => srv.close(() => r(null)));
    }
  });
});
