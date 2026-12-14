import request from 'supertest';
import { app } from '../src/server';
import { pool } from '../src/db/pool';
import { mailerService } from '../src/services/mailer';
import { COMPANY_ID, USERS, createCarpoolTrip, deleteTrips, tokenFor } from './helpers';

describe('SOS trigger, acknowledgement and resolution', () => {
  let tripId: number;
  let sosId: number;
  const mails: { to: string; subject: string }[] = [];
  const rider = tokenFor(USERS.rider);
  const admin = tokenFor(USERS.admin);

  beforeAll(async () => {
    jest.spyOn(mailerService, 'sendMail').mockImplementation(async (o) => {
      mails.push({ to: o.to, subject: o.subject });
    });
    tripId = await createCarpoolTrip();
    await pool.query(
      `INSERT INTO safety.safety_preferences (user_id, emergency_contact_name, emergency_contact_email)
       VALUES ($1, 'Test Contact', 'contact@example.org')
       ON CONFLICT (user_id) DO UPDATE SET emergency_contact_email = EXCLUDED.emergency_contact_email`,
      [USERS.rider.id]
    );
  });

  const tripless: number[] = [];

  afterAll(async () => {
    await deleteTrips(tripId);
    await pool.query(`DELETE FROM safety.sos_events WHERE id = ANY($1::bigint[])`, [tripless]);
    await pool.query(`DELETE FROM safety.safety_preferences WHERE user_id = $1`, [USERS.rider.id]);
    await pool.end();
  });

  it('rejects unauthenticated SOS', async () => {
    expect((await request(app).post('/safety/sos').send({ tripId })).status).toBe(401);
  });

  it('rejects SOS on a trip the caller is not part of', async () => {
    const res = await request(app)
      .post('/safety/sos')
      .set('Authorization', `Bearer ${tokenFor(USERS.outsider)}`)
      .send({ tripId });
    expect(res.status).toBe(403);
  });

  it('opens a persisted SOS with location and alerts the emergency contact', async () => {
    const res = await request(app)
      .post('/safety/sos')
      .set('Authorization', `Bearer ${rider}`)
      .send({ tripId, lat: 6.9042, lng: 79.9547, note: 'Driver is unwell' });
    expect(res.status).toBe(201);
    expect(res.body.event).toMatchObject({ tripId, userId: USERS.rider.id, status: 'open', trigger: 'manual', lat: 6.9042, lng: 79.9547 });
    sosId = res.body.event.id;

    const row = await pool.query(`SELECT ST_X(geom) lng, ST_Y(geom) lat FROM safety.sos_events WHERE id = $1`, [sosId]);
    expect(row.rows[0]).toEqual({ lng: 79.9547, lat: 6.9042 });
    expect(mails.find((m) => m.to === 'contact@example.org')).toBeDefined();
  });

  it('is idempotent: a second press returns the same open event', async () => {
    const res = await request(app).post('/safety/sos').set('Authorization', `Bearer ${rider}`).send({ tripId });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('already_open');
    expect(res.body.event.id).toBe(sosId);
  });

  it.each([
    ['lat without lng', { lat: 6.9 }],
    ['lng without lat', { lng: 79.86 }],
    ['latitude out of range', { lat: 91, lng: 79.86 }],
    ['longitude out of range', { lat: 6.9, lng: -181 }],
    ['non-numeric coordinates', { lat: '6.9', lng: '79.86' }],
  ])('rejects %s with 400 and opens nothing', async (_label, coords) => {
    const before = await pool.query(`SELECT count(*)::int AS n FROM safety.sos_events WHERE user_id = $1`, [USERS.driver.id]);
    const res = await request(app).post('/safety/sos').set('Authorization', `Bearer ${tokenFor(USERS.driver)}`).send({ tripId, ...coords });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_INPUT');
    const after = await pool.query(`SELECT count(*)::int AS n FROM safety.sos_events WHERE user_id = $1`, [USERS.driver.id]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('accepts an SOS without GPS coordinates', async () => {
    const res = await request(app).post('/safety/sos').set('Authorization', `Bearer ${tokenFor(USERS.driver)}`).send({ tripId });
    expect(res.status).toBe(201);
    expect(res.body.event.lat).toBeNull();
  });

  it('GET /sos/mine lists the caller’s open events', async () => {
    const res = await request(app).get('/safety/sos/mine').set('Authorization', `Bearer ${rider}`);
    expect(res.body.events.map((e: any) => e.id)).toContain(sosId);
  });

  it('only admins may list, acknowledge or resolve', async () => {
    expect((await request(app).get('/safety/sos/active').set('Authorization', `Bearer ${rider}`)).status).toBe(403);
    expect((await request(app).post(`/safety/sos/${sosId}/ack`).set('Authorization', `Bearer ${rider}`)).status).toBe(403);
  });

  it('admins of another company cannot see or touch the event', async () => {
    const otherAdmin = tokenFor(USERS.admin, COMPANY_ID + 1);
    const list = await request(app).get('/safety/sos/active').set('Authorization', `Bearer ${otherAdmin}`);
    expect(list.body.events.map((e: any) => e.id)).not.toContain(sosId);
    expect((await request(app).post(`/safety/sos/${sosId}/ack`).set('Authorization', `Bearer ${otherAdmin}`)).status).toBe(404);
  });

  it('company admin sees, acknowledges and resolves the event', async () => {
    const list = await request(app).get('/safety/sos/active').set('Authorization', `Bearer ${admin}`);
    expect(list.body.events.find((e: any) => e.id === sosId)).toMatchObject({ userName: expect.any(String) });

    const ack = await request(app).post(`/safety/sos/${sosId}/ack`).set('Authorization', `Bearer ${admin}`);
    expect(ack.status).toBe(200);
    expect(ack.body.event.status).toBe('acknowledged');

    const bad = await request(app).post(`/safety/sos/${sosId}/resolve`).set('Authorization', `Bearer ${admin}`).send({ note: '' });
    expect(bad.status).toBe(400);

    const resolved = await request(app)
      .post(`/safety/sos/${sosId}/resolve`)
      .set('Authorization', `Bearer ${admin}`)
      .send({ note: 'Called rider, driver pulled over safely' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.event).toMatchObject({ status: 'resolved', resolvedBy: USERS.admin.id });
    expect(resolved.body.event.note).toContain('Resolution: Called rider');
  });

  it('a trip-less SOS (e.g. walking to the pickup point) is also idempotent', async () => {
    const first = await request(app).post('/safety/sos').set('Authorization', `Bearer ${rider}`).send({ lat: 6.9, lng: 79.9 });
    expect(first.status).toBe(201);
    expect(first.body.event.tripId).toBeNull();
    tripless.push(first.body.event.id);
    const again = await request(app).post('/safety/sos').set('Authorization', `Bearer ${rider}`).send({});
    expect(again.status).toBe(200);
    expect(again.body.event.id).toBe(first.body.event.id);
  });

  it('after resolution a new SOS opens a fresh event', async () => {
    const res = await request(app).post('/safety/sos').set('Authorization', `Bearer ${rider}`).send({ tripId });
    expect(res.status).toBe(201);
    expect(res.body.event.id).not.toBe(sosId);
  });
});
