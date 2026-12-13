import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { bookingRouter } from '../src/routes/booking.routes';
import { adminRouter } from '../src/routes/admin.routes';
import { pool } from '../src/db/pool';

/**
 * Module 4: women-only shuttle trips. Runs against the test database: the test creates its own
 * women-only trip (cloned from seed trip 1's route and vehicle) and deletes it afterwards, which
 * cascades to any bookings, holds and waitlist rows created here.
 */
const app = express();
app.use(express.json());
app.use('/admin', adminRouter);
app.use('/', bookingRouter);

const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-jwt-key-for-dev-change-in-prod-2026!';

// docker/seed.sql: both corporate-verified
const MALE_EMPLOYEE = 5; // Kasun Wijesinghe, gender 'male'
const FEMALE_EMPLOYEE = 7; // Dilani Wickramasinghe, gender 'female'
const ADMIN = 1;

function token(userId: number, role: 'employee' | 'admin' = 'employee') {
  return jwt.sign(
    { sub: String(userId), userId, email: `user${userId}@syscolabs.com`, role, companyId: 1, corporateVerified: true, verified: true },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

describe('Module 4: women-only shuttle trips', () => {
  let womenOnlyTripId: number;
  let noGenderUserId: number;
  const createdTripIds: number[] = [];

  beforeAll(async () => {
    const trip = await pool.query(
      `INSERT INTO booking.shuttle_trips (route_id, vehicle_id, depart_at, arrive_at, booking_cutoff_at, women_only)
       SELECT route_id, vehicle_id, now() + interval '2 days', now() + interval '2 days 1 hour', now() + interval '1 day', true
       FROM booking.shuttle_trips WHERE id = 1
       RETURNING id`
    );
    womenOnlyTripId = Number(trip.rows[0].id);
    createdTripIds.push(womenOnlyTripId);

    const user = await pool.query(
      `INSERT INTO core.users (company_id, email, full_name, role, corporate_verified, gender)
       VALUES (1, $1, 'No Gender Test Employee', 'employee', true, NULL)
       RETURNING id`,
      [`nogender.${Date.now()}@syscolabs.com`]
    );
    noGenderUserId = Number(user.rows[0].id);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM booking.shuttle_trips WHERE id = ANY($1::bigint[])', [createdTripIds]);
    await pool.query('DELETE FROM core.users WHERE id = $1', [noGenderUserId]);
    await pool.end();
  });

  const gated = () => [
    { name: 'book seats', path: `/trips/${womenOnlyTripId}/bookings`, body: { partySize: 0 } },
    { name: 'create hold', path: `/trips/${womenOnlyTripId}/holds`, body: { partySize: 0 } },
    { name: 'confirm hold', path: `/trips/${womenOnlyTripId}/holds/999999/confirm`, body: {} },
    { name: 'join waitlist', path: `/trips/${womenOnlyTripId}/waitlist`, body: { partySize: 0 } },
  ];

  test('male employee is refused on every booking route (403 WOMEN_ONLY_TRIP)', async () => {
    for (const { name, path, body } of gated()) {
      const res = await request(app).post(path).set('Authorization', `Bearer ${token(MALE_EMPLOYEE)}`).send(body);
      expect({ name, status: res.status, code: res.body.error?.code }).toEqual({ name, status: 403, code: 'WOMEN_ONLY_TRIP' });
    }
  });

  test('employee with no recorded gender is refused (403)', async () => {
    const res = await request(app)
      .post(`/trips/${womenOnlyTripId}/bookings`)
      .set('Authorization', `Bearer ${token(noGenderUserId)}`)
      .send({ partySize: 1 });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('WOMEN_ONLY_TRIP');
  });

  test('female employee passes the gate on every booking route', async () => {
    for (const { name, path, body } of gated()) {
      const res = await request(app).post(path).set('Authorization', `Bearer ${token(FEMALE_EMPLOYEE)}`).send(body);
      expect({ name, code: res.body.error?.code }).not.toEqual({ name, code: 'WOMEN_ONLY_TRIP' });
      expect(res.status).not.toBe(403);
    }
  });

  test('female employee can book a seat end to end (201)', async () => {
    const res = await request(app)
      .post(`/trips/${womenOnlyTripId}/bookings`)
      .set('Authorization', `Bearer ${token(FEMALE_EMPLOYEE)}`)
      .send({ partySize: 1 });
    expect(res.status).toBe(201);
    expect(Number(res.body.booking.tripId)).toBe(womenOnlyTripId);
    expect(res.body.booking.status).toBe('confirmed');
  });

  test('ordinary trips stay open to everyone', async () => {
    const res = await request(app)
      .post('/trips/1/bookings')
      .set('Authorization', `Bearer ${token(MALE_EMPLOYEE)}`)
      .send({ partySize: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('unknown trip falls through to the handler instead of a 403', async () => {
    const res = await request(app)
      .post('/trips/987654321/bookings')
      .set('Authorization', `Bearer ${token(MALE_EMPLOYEE)}`)
      .send({ partySize: 1 });
    expect(res.status).not.toBe(403);
  });

  test('trip detail and search expose the womenOnly flag', async () => {
    const detail = await request(app).get(`/trips/${womenOnlyTripId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.trip.womenOnly).toBe(true);

    const search = await request(app).get('/trips');
    expect(search.status).toBe(200);
    const listed = search.body.trips.find((t: any) => Number(t.id) === womenOnlyTripId);
    expect(listed?.womenOnly).toBe(true);
  });

  test('admin can create a women-only trip and switch the flag off', async () => {
    const departAt = new Date(Date.now() + 3 * 86400000).toISOString();
    const arriveAt = new Date(Date.now() + 3 * 86400000 + 3600000).toISOString();
    const bookingCutoffAt = new Date(Date.now() + 2 * 86400000).toISOString();
    const seedTrip = await pool.query('SELECT route_id, vehicle_id FROM booking.shuttle_trips WHERE id = 1');

    const created = await request(app)
      .post('/admin/trips')
      .set('Authorization', `Bearer ${token(ADMIN, 'admin')}`)
      .send({
        routeId: Number(seedTrip.rows[0].route_id),
        vehicleId: Number(seedTrip.rows[0].vehicle_id),
        departAt,
        arriveAt,
        bookingCutoffAt,
        womenOnly: true,
      });
    expect(created.status).toBe(201);
    const newId = Number(created.body.trip.id);
    createdTripIds.push(newId);
    expect(created.body.trip.women_only).toBe(true);

    const patched = await request(app)
      .patch(`/trips/${newId}`)
      .set('Authorization', `Bearer ${token(ADMIN, 'admin')}`)
      .send({ womenOnly: false });
    expect(patched.status).toBe(200);
    expect(patched.body.trip.women_only).toBe(false);
  });

  test('trips created without the flag default to open', async () => {
    const departAt = new Date(Date.now() + 4 * 86400000).toISOString();
    const res = await request(app)
      .post('/trips')
      .set('Authorization', `Bearer ${token(ADMIN, 'admin')}`)
      .send({
        routeId: 1,
        vehicleId: 1,
        departAt,
        arriveAt: new Date(Date.parse(departAt) + 3600000).toISOString(),
        bookingCutoffAt: new Date(Date.parse(departAt) - 3600000).toISOString(),
      });
    expect(res.status).toBe(201);
    createdTripIds.push(Number(res.body.trip.id));
    expect(res.body.trip.women_only).toBe(false);
  });

  test('database failure during the eligibility lookup fails closed with 503', async () => {
    // First pool.query is the corporate verification lookup; the second is the women-only lookup.
    const real = pool.query.bind(pool);
    let calls = 0;
    const spy = jest.spyOn(pool, 'query').mockImplementation(((...args: any[]) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error('connection refused'));
      return (real as any)(...args);
    }) as any);
    const res = await request(app)
      .post(`/trips/${womenOnlyTripId}/bookings`)
      .set('Authorization', `Bearer ${token(FEMALE_EMPLOYEE)}`)
      .send({ partySize: 1 });
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('ELIGIBILITY_CHECK_FAILED');
  });
});
