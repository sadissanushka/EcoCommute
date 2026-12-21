import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { bookingRouter } from '../src/routes/booking.routes';
import { JWT_SECRET } from '../src/middleware/auth';
import { pool } from '../src/db/pool';

const app = express();
app.use(express.json());
app.use('/', bookingRouter);

function makeToken(userId: number, corporateVerified: boolean) {
  return jwt.sign(
    {
      sub: userId.toString(),
      userId,
      email: 'emp1@syscolabs.com',
      role: 'employee',
      companyId: 1,
      corporateVerified,
      verified: corporateVerified,
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

describe('Corporate email verification gate on commuter booking routes', () => {
  const unverified = makeToken(5, false);
  const verified = makeToken(5, true);

  afterAll(async () => {
    await pool.end();
  });

  it('rejects POST /trips/:id/bookings for an unverified account with 403', async () => {
    const res = await request(app)
      .post('/trips/1/bookings')
      .set('Authorization', `Bearer ${unverified}`)
      .set('Idempotency-Key', '11111111-1111-4111-8111-111111111111')
      .send({ partySize: 1 });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  it('rejects seat holds and waitlist joins for an unverified account with 403', async () => {
    const hold = await request(app)
      .post('/trips/1/holds')
      .set('Authorization', `Bearer ${unverified}`)
      .send({ partySize: 1 });
    expect(hold.status).toBe(403);
    expect(hold.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');

    const waitlist = await request(app)
      .post('/trips/1/waitlist')
      .set('Authorization', `Bearer ${unverified}`)
      .send({ partySize: 1 });
    expect(waitlist.status).toBe(403);
    expect(waitlist.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  it('rejects GET /bookings/me for an unverified account with 403', async () => {
    const res = await request(app).get('/bookings/me').set('Authorization', `Bearer ${unverified}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  it('still returns 401 (not 403) when no token is sent', async () => {
    const res = await request(app).get('/bookings/me');
    expect(res.status).toBe(401);
  });

  it('lets a verified account through to GET /bookings/me', async () => {
    const res = await request(app).get('/bookings/me').set('Authorization', `Bearer ${verified}`);
    expect(res.status).toBe(200);
  });

  it('keeps the public trip listing open without verification', async () => {
    const res = await request(app).get('/trips').set('Authorization', `Bearer ${unverified}`);
    expect(res.status).not.toBe(403);
  });
});
