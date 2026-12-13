import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { bookingRouter } from '../src/routes/booking.routes';
import { pool } from '../src/db/pool';

/**
 * Module 4: seat booking is limited to corporate-verified employees. These tests run against the
 * real test database (core.users.corporate_verified is the source of truth) and use a request body
 * that fails validation after the gate, so no booking rows are created.
 */
const app = express();
app.use(express.json());
app.use('/', bookingRouter);

const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-jwt-key-for-dev-change-in-prod-2026!';
const VERIFIED_SEED_USER = 5; // emp1@syscolabs.com, corporate_verified = true in docker/seed.sql

function makeToken(userId: number, claimVerified: boolean) {
  return jwt.sign(
    {
      sub: String(userId),
      userId,
      email: `user${userId}@syscolabs.com`,
      role: 'employee',
      companyId: 1,
      corporateVerified: claimVerified,
      verified: claimVerified,
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

const GATED: Array<{ name: string; path: string; body: object }> = [
  { name: 'book seats', path: '/trips/1/bookings', body: { partySize: 0 } },
  { name: 'create hold', path: '/trips/1/holds', body: { partySize: 0 } },
  { name: 'confirm hold', path: '/trips/1/holds/999999/confirm', body: {} },
  { name: 'join waitlist', path: '/trips/1/waitlist', body: { partySize: 0 } },
];

describe('Module 4: corporate verification gate on seat booking', () => {
  let unverifiedUserId: number;

  beforeAll(async () => {
    const res = await pool.query(
      `INSERT INTO core.users (company_id, email, full_name, role, corporate_verified)
       VALUES (1, $1, 'Unverified Test Employee', 'employee', false)
       RETURNING id`,
      [`unverified.${Date.now()}@syscolabs.com`]
    );
    unverifiedUserId = Number(res.rows[0].id);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM core.users WHERE id = $1', [unverifiedUserId]);
    await pool.end();
  });

  test.each(GATED)('unverified user is refused: $name (403)', async ({ path, body }) => {
    const res = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${makeToken(unverifiedUserId, false)}`)
      .send(body);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  test.each(GATED)('verified user passes the gate: $name', async ({ path, body }) => {
    const res = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${makeToken(VERIFIED_SEED_USER, true)}`)
      .send(body);
    expect(res.status).not.toBe(403);
    expect(res.body.error?.code).not.toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  test('a stale "verified" JWT claim does not bypass the database flag', async () => {
    const res = await request(app)
      .post('/trips/1/bookings')
      .set('Authorization', `Bearer ${makeToken(unverifiedUserId, true)}`)
      .send({ partySize: 0 });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  test('a stale "unverified" JWT claim does not block a user verified since login', async () => {
    const res = await request(app)
      .post('/trips/1/bookings')
      .set('Authorization', `Bearer ${makeToken(VERIFIED_SEED_USER, false)}`)
      .send({ partySize: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('unverified user can still read their bookings', async () => {
    const res = await request(app)
      .get('/bookings/me')
      .set('Authorization', `Bearer ${makeToken(unverifiedUserId, false)}`);
    expect(res.status).toBe(200);
  });

  test('unverified user can still cancel (cancellation is not gated)', async () => {
    const res = await request(app)
      .delete('/bookings/999999')
      .set('Authorization', `Bearer ${makeToken(unverifiedUserId, false)}`);
    expect(res.status).not.toBe(403);
  });

  test('unauthenticated request is rejected before the verification lookup (401)', async () => {
    const res = await request(app).post('/trips/1/bookings').send({ partySize: 1 });
    expect(res.status).toBe(401);
  });

  test('database failure during the lookup fails closed with 503', async () => {
    const spy = jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('connection refused') as never);
    const res = await request(app)
      .post('/trips/1/bookings')
      .set('Authorization', `Bearer ${makeToken(VERIFIED_SEED_USER, true)}`)
      .send({ partySize: 1 });
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('VERIFICATION_CHECK_FAILED');
  });
});
