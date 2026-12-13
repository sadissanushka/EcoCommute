import request from 'supertest';
import { app } from '../src/server';
import { pool } from '../src/db/pool';
import { mailerService } from '../src/services/mailer';
import { USERS } from './helpers';

/**
 * Corporate email OTP flow against the real database. The code is captured from the outbound
 * email (the mailer is the only place the plaintext code exists).
 */
describe('Corporate email OTP verification', () => {
  const email = USERS.femaleRider.email;
  let sentTexts: string[] = [];
  let originalVerified: boolean;

  const lastCode = () => {
    const m = sentTexts[sentTexts.length - 1]?.match(/code is (\d{6})/);
    return m ? m[1] : null;
  };

  beforeAll(async () => {
    jest.spyOn(mailerService, 'sendMail').mockImplementation(async (opts) => {
      sentTexts.push(opts.text);
    });
    const u = await pool.query(`SELECT corporate_verified FROM core.users WHERE id = $1`, [USERS.femaleRider.id]);
    originalVerified = u.rows[0].corporate_verified;
    await pool.query(`DELETE FROM safety.otp_requests WHERE email = $1`, [email]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM safety.otp_requests WHERE email = $1`, [email]);
    await pool.query(`UPDATE core.users SET corporate_verified = $2 WHERE id = $1`, [USERS.femaleRider.id, originalVerified]);
    if (!originalVerified) await pool.query(`DELETE FROM safety.verified_users WHERE user_id = $1`, [USERS.femaleRider.id]);
    await pool.end();
  });

  it('rejects malformed emails', async () => {
    const res = await request(app).post('/otp/request').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
  });

  it('rejects domains that are not registered in core.companies', async () => {
    const res = await request(app).post('/otp/request').send({ email: 'someone@gmail.com' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_DOMAIN');
  });

  it('issues a code for a registered company domain and stores only its HMAC', async () => {
    const res = await request(app).post('/otp/request').send({ email });
    expect(res.status).toBe(200);
    expect(res.body.company).toBe('Sysco LABS Sri Lanka');
    expect(res.body).not.toHaveProperty('debugOtp');
    const code = lastCode();
    expect(code).toMatch(/^\d{6}$/);

    const row = await pool.query(`SELECT otp_hash FROM safety.otp_requests WHERE email = $1 AND consumed = false`, [email]);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].otp_hash).not.toContain(code);
    expect(row.rows[0].otp_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('enforces the 60 s resend cooldown', async () => {
    const res = await request(app).post('/otp/request').send({ email });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('counts wrong guesses and reports attempts remaining', async () => {
    const wrong = lastCode() === '000000' ? '111111' : '000000';
    const res = await request(app).post('/otp/confirm').send({ email, otp: wrong });
    expect(res.status).toBe(400);
    expect(res.body.attemptsRemaining).toBe(4);
  });

  it('verifies the correct code, marks the user verified and consumes the code', async () => {
    const res = await request(app).post('/otp/confirm').send({ email, otp: lastCode() });
    expect(res.status).toBe(200);
    expect(res.body.corporateVerified).toBe(true);
    expect(res.body.accountLinked).toBe(true);

    const u = await pool.query(`SELECT corporate_verified FROM core.users WHERE id = $1`, [USERS.femaleRider.id]);
    expect(u.rows[0].corporate_verified).toBe(true);
    const v = await pool.query(`SELECT corporate_email FROM safety.verified_users WHERE user_id = $1`, [USERS.femaleRider.id]);
    expect(v.rows[0].corporate_email).toBe(email);

    const replay = await request(app).post('/otp/confirm').send({ email, otp: lastCode() });
    expect(replay.status).toBe(400);
  });

  it('invalidates a code after 5 failed attempts', async () => {
    await pool.query(`DELETE FROM safety.otp_requests WHERE email = $1`, [email]);
    await request(app).post('/otp/request').send({ email }).expect(200);
    const wrong = lastCode() === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await request(app).post('/otp/confirm').send({ email, otp: wrong });
    const res = await request(app).post('/otp/confirm').send({ email, otp: lastCode() });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_OR_EXPIRED_OTP');
  });
});
