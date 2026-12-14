import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { pool } from '../db/pool';
import { config } from '../config';
import { mailerService } from '../services/mailer';
import { createRateLimiter } from '../middleware/rateLimit';

export const otpRouter = Router();

// One limiter per endpoint, shared by both mount points (/otp and /safety/otp).
export const otpRequestLimiter = createRateLimiter({
  name: 'verification code', windowMs: config.otpIpWindowMs, max: config.otpIpRequestMax,
});
export const otpConfirmLimiter = createRateLimiter({
  name: 'code confirmation', windowMs: config.otpIpWindowMs, max: config.otpIpConfirmMax,
});

const OtpRequestSchema = z.object({ email: z.string().trim().toLowerCase().email() });
const OtpConfirmSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  otp: z.string().regex(/^\d{6}$/, 'OTP must be a 6-digit numeric string'),
});

export function computeOtpHmac(email: string, otp: string): string {
  // Binding the email into the MAC means a stored hash is useless for any other address.
  return crypto.createHmac('sha256', config.otpSecret).update(`${email}:${otp}`).digest('hex');
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Wrong guesses spent on this email across all of its codes inside the rolling window, and when
 * the oldest of them ages out. Derived from otp_requests.attempts, so it survives restarts and is
 * shared by every replica.
 */
async function guessBudget(db: Queryable, email: string): Promise<{ remaining: number; retryAfterSec: number }> {
  const r = await db.query(
    `SELECT COALESCE(SUM(attempts), 0)::int AS used,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (
              MIN(created_at) FILTER (WHERE attempts > 0) + make_interval(mins => $2::int) - now()))))::int AS retry
     FROM safety.otp_requests
     WHERE email = $1 AND created_at > now() - make_interval(mins => $2::int)`,
    [email, config.otpEmailGuessWindowMin]
  );
  return {
    remaining: Math.max(0, config.otpEmailGuessBudget - r.rows[0].used),
    retryAfterSec: r.rows[0].retry ?? 1,
  };
}

function budgetExhausted(res: Response, retryAfterSec: number) {
  res.setHeader('Retry-After', String(retryAfterSec));
  return res.status(429).json({
    error: 'OTP_GUESS_BUDGET_EXHAUSTED',
    message: `Too many incorrect codes for this email. Try again in ${Math.ceil(retryAfterSec / 60)} min.`,
    retryAfterSec,
  });
}

/**
 * POST /otp/request
 * Issues a 6-digit code (crypto.randomInt) for an email whose domain belongs to a registered
 * company in core.companies. Only the HMAC is stored. One active code per email, 60 s cooldown.
 */
otpRouter.post(
  '/request',
  otpRequestLimiter,
  wrap(async (req, res) => {
    const parsed = OtpRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'INVALID_EMAIL', message: 'A valid email address is required' });
    }
    const { email } = parsed.data;
    const domain = email.split('@')[1];

    const company = await pool.query(`SELECT id, name FROM core.companies WHERE $1 = ANY(email_domains)`, [domain]);
    if (!company.rows.length) {
      return res.status(400).json({
        error: 'INVALID_DOMAIN',
        message: 'This email domain is not registered for a corporate commuter programme',
      });
    }

    // Issuing a fresh code must not reset the guess allowance.
    const budget = await guessBudget(pool, email);
    if (budget.remaining === 0) return budgetExhausted(res, budget.retryAfterSec);

    const recent = await pool.query(
      `SELECT EXTRACT(EPOCH FROM (now() - created_at))::int AS age_sec FROM safety.otp_requests
       WHERE email = $1 AND created_at > now() - make_interval(secs => $2)
       ORDER BY created_at DESC LIMIT 1`,
      [email, config.otpResendCooldownSec]
    );
    if (recent.rows.length) {
      const retryAfter = config.otpResendCooldownSec - recent.rows[0].age_sec;
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: 'RATE_LIMIT_EXCEEDED',
        message: `Please wait ${retryAfter} s before requesting another code`,
        retryAfterSec: retryAfter,
      });
    }

    const rawOtp = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE safety.otp_requests SET consumed = true WHERE email = $1 AND consumed = false`, [email]);
      await client.query(
        `INSERT INTO safety.otp_requests (user_id, email, otp_hash, expires_at)
         VALUES ((SELECT id FROM core.users WHERE email = $1), $1, $2, now() + make_interval(mins => $3))`,
        [email, computeOtpHmac(email, rawOtp), config.otpTtlMinutes]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    await mailerService.sendMail({
      to: email,
      subject: 'EcoCommute: your corporate verification code',
      text:
        `Your EcoCommute verification code is ${rawOtp}.\n` +
        `It expires in ${config.otpTtlMinutes} minutes. If you did not request it, ignore this email.`,
    });

    return res.status(200).json({
      status: 'sent',
      message: `A 6-digit verification code was sent to ${email}`,
      company: company.rows[0].name,
      expiresInMinutes: config.otpTtlMinutes,
      resendAfterSec: config.otpResendCooldownSec,
    });
  })
);

/**
 * POST /otp/confirm
 * Constant-time comparison against the stored HMAC; max 5 attempts per code and a per-email
 * guess budget across codes (config.otpEmailGuessBudget). On success the user
 * is recorded in safety.verified_users and core.users.corporate_verified is set.
 */
otpRouter.post(
  '/confirm',
  otpConfirmLimiter,
  wrap(async (req, res) => {
    const parsed = OtpConfirmSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'INVALID_INPUT', message: 'Valid email and 6-digit OTP required' });
    }
    const { email, otp } = parsed.data;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const rec = await client.query(
        `SELECT id, otp_hash, attempts, expires_at < now() AS expired
         FROM safety.otp_requests WHERE email = $1 AND consumed = false
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [email]
      );
      if (!rec.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'INVALID_OR_EXPIRED_OTP', message: 'No active code for this email. Request a new one.' });
      }
      const r = rec.rows[0];

      if (r.expired || r.attempts >= config.maxOtpAttempts) {
        await client.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [r.id]);
        await client.query('COMMIT');
        return r.expired
          ? res.status(400).json({ error: 'EXPIRED_OTP', message: 'Code expired. Request a new one.' })
          : res.status(429).json({ error: 'MAX_ATTEMPTS_EXCEEDED', message: 'Too many attempts. Request a new code.' });
      }

      const budget = await guessBudget(client, email);
      if (budget.remaining === 0) {
        await client.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [r.id]);
        await client.query('COMMIT');
        return budgetExhausted(res, budget.retryAfterSec);
      }

      const candidate = Buffer.from(computeOtpHmac(email, otp), 'hex');
      const stored = Buffer.from(r.otp_hash, 'hex');
      const ok = candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);

      if (!ok) {
        const attempts = r.attempts + 1;
        const remaining = Math.max(0, Math.min(config.maxOtpAttempts - attempts, budget.remaining - 1));
        await client.query(
          `UPDATE safety.otp_requests SET attempts = $2::int, consumed = $3::boolean WHERE id = $1`,
          [r.id, attempts, remaining === 0]
        );
        await client.query('COMMIT');
        return res.status(400).json({
          error: 'INVALID_OTP',
          message: 'The code is incorrect',
          attemptsRemaining: remaining,
        });
      }

      await client.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [r.id]);
      const user = await client.query(`SELECT id FROM core.users WHERE email = $1`, [email]);
      if (user.rows.length) {
        const userId = user.rows[0].id;
        await client.query(
          `INSERT INTO safety.verified_users (user_id, corporate_email) VALUES ($1, $2)
           ON CONFLICT (user_id) DO UPDATE SET corporate_email = EXCLUDED.corporate_email, verified_at = now()`,
          [userId, email]
        );
        await client.query(`UPDATE core.users SET corporate_verified = true, updated_at = now() WHERE id = $1`, [userId]);
      }
      await client.query('COMMIT');

      return res.status(200).json({
        status: 'verified',
        email,
        corporateVerified: true,
        accountLinked: user.rows.length > 0,
        message: 'Corporate email verified',
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  })
);
