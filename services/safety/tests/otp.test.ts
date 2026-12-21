import request from 'supertest';
import { app } from '../src/server';
import { pool } from '../src/db/pool';
import { mailerService } from '../src/services/mailer';

describe('Step 1.5 & 1.6: Corporate Email OTP Verification Suite', () => {
  const createdEmails: string[] = [];
  let seq = 0;

  const uniqueEmail = (prefix: string, domain = 'syscolabs.com') =>
    `${prefix}.${Date.now()}.${++seq}@${domain}`;

  // Registers a throwaway account directly in core.users (OTP codes are only issued to accounts).
  async function createUser(email: string, corporateVerified = false): Promise<number> {
    const res = await pool.query(
      `INSERT INTO core.users (email, full_name, role, corporate_verified)
       VALUES ($1, 'OTP Test User', 'employee', $2) RETURNING id`,
      [email, corporateVerified]
    );
    createdEmails.push(email);
    return res.rows[0].id;
  }

  const codeFromMail = (text: string) => text.match(/\b\d{6}\b/)![0];

  async function otpRowsFor(email: string) {
    const res = await pool.query(
      `SELECT id, consumed FROM safety.otp_requests WHERE email = $1 ORDER BY id`,
      [email]
    );
    return res.rows;
  }

  afterAll(async () => {
    if (createdEmails.length > 0) {
      await pool.query(
        `DELETE FROM safety.verified_users WHERE user_id IN (SELECT id FROM core.users WHERE email = ANY($1))`,
        [createdEmails]
      );
      await pool.query(`DELETE FROM safety.otp_requests WHERE email = ANY($1)`, [createdEmails]);
      await pool.query(`DELETE FROM core.users WHERE email = ANY($1)`, [createdEmails]);
    }
    await pool.end();
  });

  beforeEach(() => {
    mailerService.clearSentMails();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('POST /safety/otp/request', () => {
    it('rejects a malformed email address with 400', async () => {
      const res = await request(app).post('/safety/otp/request').send({ email: 'not-an-email' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_EMAIL');
    });

    it('answers an unregistered email with the generic 200 and sends nothing', async () => {
      const email = uniqueEmail('nobody');
      const res = await request(app).post('/safety/otp/request').send({ email });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.message).toBe('If an account exists for this email, a 6-digit verification code has been sent.');
      expect(res.body.debugOtp).toBeUndefined();
      expect(mailerService.getSentMails()).toHaveLength(0);
      expect(await otpRowsFor(email)).toHaveLength(0);
    });

    it('gives unregistered and registered emails the same response body', async () => {
      const registered = uniqueEmail('same.reg');
      await createUser(registered);
      const regRes = await request(app).post('/safety/otp/request').send({ email: registered });
      const anonRes = await request(app).post('/safety/otp/request').send({ email: uniqueEmail('same.anon') });

      const { debugOtp: _ignored, ...regBody } = regRes.body;
      expect(regRes.status).toBe(anonRes.status);
      expect(regBody).toEqual(anonRes.body);
    });

    it('rate-limits unregistered emails too, so 429 does not reveal registration', async () => {
      const email = uniqueEmail('nobody.rl');
      expect((await request(app).post('/safety/otp/request').send({ email })).status).toBe(200);

      const res2 = await request(app).post('/safety/otp/request').send({ email });
      expect(res2.status).toBe(429);
      expect(res2.body.error).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('emails a code (text and HTML) to a registered, unverified account', async () => {
      const email = uniqueEmail('emp.test');
      await createUser(email);

      const res = await request(app).post('/safety/otp/request').send({ email });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.expiresInMinutes).toBe(10);

      const sent = mailerService.getSentMails();
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe(email);
      const code = codeFromMail(sent[0].text);
      expect(res.body.debugOtp).toBe(code);
      expect(sent[0].text).toContain('EcoCommute');
      expect(sent[0].text).toContain('expires in 10 minutes');
      expect(sent[0].text).toContain("If you didn't request this, ignore this email.");
      expect(sent[0].html).toContain(code);
      expect(sent[0].html).toContain('expires in 10 minutes');
      expect(sent[0].html).toContain('ignore this email');
    });

    it('issues a code to a registered account on a personal domain (gmail.com)', async () => {
      const email = uniqueEmail('demo.gmail', 'gmail.com');
      await createUser(email);

      const res = await request(app).post('/safety/otp/request').send({ email });
      expect(res.status).toBe(200);
      expect(mailerService.getSentMails().some((m) => m.to === email)).toBe(true);
    });

    it('does not send a code to an already verified account', async () => {
      const email = uniqueEmail('already.verified');
      await createUser(email, true);

      const res = await request(app).post('/safety/otp/request').send({ email });

      expect(res.status).toBe(200);
      expect(res.body.alreadyVerified).toBe(true);
      expect(mailerService.getSentMails()).toHaveLength(0);
      expect(await otpRowsFor(email)).toHaveLength(0);
    });

    it('enforces 60-second rate limiting per email address', async () => {
      const email = uniqueEmail('ratelimit');
      await createUser(email);

      const res1 = await request(app).post('/safety/otp/request').send({ email });
      expect(res1.status).toBe(200);

      const res2 = await request(app).post('/safety/otp/request').send({ email });
      expect(res2.status).toBe(429);
      expect(res2.body.error).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('returns 502 EMAIL_SEND_FAILED when sending fails and leaves the code unusable', async () => {
      const email = uniqueEmail('mail.fail');
      await createUser(email);

      let attemptedText = '';
      jest.spyOn(mailerService, 'sendMail').mockImplementationOnce(async (options) => {
        attemptedText = options.text;
        throw new Error('SMTP connection refused');
      });

      const res = await request(app).post('/safety/otp/request').send({ email });
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('EMAIL_SEND_FAILED');
      expect(res.body.debugOtp).toBeUndefined();

      // The code that was generated must not be accepted.
      const rows = await otpRowsFor(email);
      expect(rows).toHaveLength(1);
      expect(rows[0].consumed).toBe(true);
      const confirmRes = await request(app)
        .post('/safety/otp/confirm')
        .send({ email, otp: codeFromMail(attemptedText) });
      expect(confirmRes.status).toBe(400);
      expect(confirmRes.body.error).toBe('INVALID_OR_EXPIRED_OTP');

      // A failed send does not lock the user out of retrying.
      const retry = await request(app).post('/safety/otp/request').send({ email });
      expect(retry.status).toBe(200);
    });
  });

  describe('POST /safety/otp/confirm', () => {
    it('successfully confirms a valid 6-digit OTP and verifies the user', async () => {
      const email = uniqueEmail('confirm.ok');
      const userId = await createUser(email);

      const reqRes = await request(app).post('/safety/otp/request').send({ email });
      expect(reqRes.status).toBe(200);
      const otp = codeFromMail(mailerService.getSentMails()[0].text);

      const confirmRes = await request(app).post('/safety/otp/confirm').send({ email, otp });

      expect(confirmRes.status).toBe(200);
      expect(confirmRes.body.status).toBe('verified');
      expect(confirmRes.body.corporateVerified).toBe(true);

      const userRes = await pool.query(`SELECT corporate_verified FROM core.users WHERE id = $1`, [userId]);
      expect(userRes.rows[0].corporate_verified).toBe(true);
    });

    it('decrements remaining attempts on incorrect code entry', async () => {
      const email = uniqueEmail('confirm.fail');
      await createUser(email);
      const reqRes = await request(app).post('/safety/otp/request').send({ email });
      const wrong = reqRes.body.debugOtp === '000000' ? '111111' : '000000';

      const failRes = await request(app).post('/safety/otp/confirm').send({ email, otp: wrong });

      expect(failRes.status).toBe(400);
      expect(failRes.body.error).toBe('INVALID_OTP');
      expect(failRes.body.attemptsRemaining).toBe(4);
    });

    it('rejects an already consumed code upon reuse', async () => {
      const email = uniqueEmail('confirm.reuse');
      await createUser(email);
      await request(app).post('/safety/otp/request').send({ email });
      const otp = codeFromMail(mailerService.getSentMails()[0].text);

      const res1 = await request(app).post('/safety/otp/confirm').send({ email, otp });
      expect(res1.status).toBe(200);

      const res2 = await request(app).post('/safety/otp/confirm').send({ email, otp });
      expect(res2.status).toBe(400);
      expect(res2.body.error).toBe('INVALID_OR_EXPIRED_OTP');
    });
  });
});
