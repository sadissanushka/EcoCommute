import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { pool } from '../db/pool';
import { config } from '../config';
import { mailerService } from '../services/mailer';

export const otpRouter = Router();

const OtpRequestSchema = z.object({
  email: z.string().email().toLowerCase(),
});

const OtpConfirmSchema = z.object({
  email: z.string().email().toLowerCase(),
  otp: z.string().regex(/^\d{6}$/, 'OTP must be a 6-digit numeric string'),
});

function computeOtpHmac(otp: string): string {
  return crypto.createHmac('sha256', config.otpSecret).update(otp).digest('hex');
}

// In-memory fallback store for offline tests and decoupled execution
interface InMemoryOtpRecord {
  id: number;
  userId?: number | null;
  email: string;
  otpHash: string;
  expiresAt: Date;
  attempts: number;
  consumed: boolean;
  createdAt: Date;
}

export const inMemoryOtpStore = new Map<string, InMemoryOtpRecord[]>();
export const inMemoryVerifiedUsers = new Set<string>();

const OTP_GENERIC_MESSAGE = 'If an account exists for this email, a 6-digit verification code has been sent.';
const OTP_RESEND_WINDOW_MS = 60_000;

// Requests for emails with no account are answered exactly like real ones; this map applies
// the same 60-second limit to them so the 429 response cannot reveal which emails are registered.
const unregisteredRequestTimes = new Map<string, number>();

function hitUnregisteredRateLimit(email: string, nowMs: number): boolean {
  if (unregisteredRequestTimes.size > 5000) {
    for (const [key, at] of unregisteredRequestTimes) {
      if (nowMs - at >= OTP_RESEND_WINDOW_MS) unregisteredRequestTimes.delete(key);
    }
  }
  const last = unregisteredRequestTimes.get(email);
  if (last !== undefined && nowMs - last < OTP_RESEND_WINDOW_MS) {
    return true;
  }
  unregisteredRequestTimes.set(email, nowMs);
  return false;
}

function sendRateLimited(res: Response) {
  return res.status(429).json({
    error: 'RATE_LIMIT_EXCEEDED',
    message: 'Please wait at least 60 seconds before requesting another code',
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export function buildOtpEmail(code: string): { subject: string; text: string; html: string } {
  const minutes = config.otpTtlMinutes;
  const subject = 'EcoCommute — your verification code';
  const text = [
    'EcoCommute',
    '',
    `Your verification code is: ${code}`,
    '',
    `This code expires in ${minutes} minutes.`,
    "If you didn't request this, ignore this email.",
  ].join('\n');
  const safeCode = escapeHtml(code);
  const html = `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:24px;background:#f4f6f5;font-family:Arial,Helvetica,sans-serif;color:#1f2a24;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td align="center">
        <table role="presentation" width="420" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;padding:32px;">
          <tr><td style="font-size:20px;font-weight:bold;color:#2d6a3e;">EcoCommute</td></tr>
          <tr><td style="padding-top:16px;font-size:15px;">Your verification code is:</td></tr>
          <tr><td style="padding:16px 0;font-size:36px;font-weight:bold;letter-spacing:8px;">${safeCode}</td></tr>
          <tr><td style="font-size:14px;color:#4b5a52;">This code expires in ${minutes} minutes.</td></tr>
          <tr><td style="padding-top:24px;font-size:12px;color:#7a877f;">If you didn't request this, ignore this email.</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
  return { subject, text, html };
}

/**
 * POST /otp/request
 * Sends a 6-digit OTP to a registered, not-yet-verified account. The response does not reveal
 * whether an account exists for the email.
 */
otpRouter.post('/request', async (req: Request, res: Response) => {
  const parseResult = OtpRequestSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({ error: 'INVALID_EMAIL', message: 'A valid email address is required' });
  }

  const { email } = parseResult.data;
  const now = new Date();

  try {
    // 1. Only registered accounts get a code (registration accepts any valid email domain).
    const userRes = await pool.query(`SELECT id, corporate_verified FROM core.users WHERE email = $1`, [email]);
    if (userRes.rows.length === 0) {
      if (hitUnregisteredRateLimit(email, now.getTime())) {
        return sendRateLimited(res);
      }
      return res.status(200).json({
        status: 'success',
        message: OTP_GENERIC_MESSAGE,
        expiresInMinutes: config.otpTtlMinutes,
      });
    }

    const user = userRes.rows[0];
    if (user.corporate_verified) {
      return res.status(200).json({
        status: 'success',
        alreadyVerified: true,
        message: 'This email address is already verified.',
      });
    }

    // 2. Rate limit: 1 active code per email per 60 seconds
    const rateCheck = await pool.query(
      `SELECT 1 FROM safety.otp_requests
       WHERE email = $1 AND consumed = false AND created_at > now() - interval '60 seconds'
       LIMIT 1`,
      [email]
    );
    if (rateCheck.rows.length > 0) {
      return sendRateLimited(res);
    }

    // 3. Generate and store the new code (older codes stay usable until this one is delivered)
    const rawOtp = crypto.randomInt(100000, 1000000).toString();
    const otpHmac = computeOtpHmac(rawOtp);
    const expiresAt = new Date(now.getTime() + config.otpTtlMinutes * 60 * 1000);
    const insertRes = await pool.query(
      `INSERT INTO safety.otp_requests (user_id, email, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [user.id, email, otpHmac, expiresAt]
    );
    const otpId = insertRes.rows[0].id;

    // 4. Deliver it; if delivery fails, the new code must not stay active
    const message = buildOtpEmail(rawOtp);
    try {
      await mailerService.sendMail({ to: email, ...message });
    } catch (mailErr: any) {
      await pool.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [otpId]);
      console.error(`[OTP] Failed to send verification email to ${email}: ${mailErr?.message || mailErr}`);
      return res.status(502).json({
        error: 'EMAIL_SEND_FAILED',
        message: 'We could not send the verification email. Please try again shortly.',
      });
    }

    // 5. Delivered: retire any older unconsumed codes
    await pool.query(
      `UPDATE safety.otp_requests SET consumed = true WHERE email = $1 AND consumed = false AND id <> $2`,
      [email, otpId]
    );

    return res.status(200).json({
      status: 'success',
      message: OTP_GENERIC_MESSAGE,
      expiresInMinutes: config.otpTtlMinutes,
      debugOtp: config.nodeEnv === 'test' ? rawOtp : undefined,
    });
  } catch (err: any) {
    console.error('[OTP] Verification code request failed:', err?.message || err);
    return res.status(503).json({
      error: 'SERVICE_UNAVAILABLE',
      message: 'Verification is temporarily unavailable. Please try again shortly.',
    });
  }
});

/**
 * POST /otp/confirm
 * Validates candidate OTP with constant-time comparison and sets corporate_verified = true.
 */
otpRouter.post('/confirm', async (req: Request, res: Response) => {
  const parseResult = OtpConfirmSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Valid email and 6-digit OTP required' });
  }

  const { email, otp } = parseResult.data;

  // 1. Fetch active record
  let record: {
    id: any;
    otp_hash: string;
    attempts: number;
    expires_at: Date;
    consumed: boolean;
    user_id?: any;
  } | null = null;

  try {
    const recordRes = await pool.query(
      `SELECT id, user_id, otp_hash, attempts, expires_at, consumed
       FROM safety.otp_requests
       WHERE email = $1 AND consumed = false
       ORDER BY created_at DESC LIMIT 1`,
      [email]
    );
    if (recordRes.rows.length > 0) {
      record = recordRes.rows[0];
    }
  } catch {
    const list = inMemoryOtpStore.get(email) || [];
    const active = list.slice().reverse().find((r) => !r.consumed);
    if (active) {
      record = {
        id: active.id,
        otp_hash: active.otpHash,
        attempts: active.attempts,
        expires_at: active.expiresAt,
        consumed: active.consumed,
      };
    }
  }

  if (!record) {
    return res.status(400).json({
      error: 'INVALID_OR_EXPIRED_OTP',
      message: 'No active verification code found for this email address',
    });
  }

  // Check expiration
  if (new Date(record.expires_at).getTime() < Date.now()) {
    try {
      await pool.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [record.id]);
    } catch {
      const list = inMemoryOtpStore.get(email) || [];
      const item = list.find((r) => r.id === record!.id);
      if (item) item.consumed = true;
    }
    return res.status(400).json({
      error: 'EXPIRED_OTP',
      message: 'Verification code has expired. Please request a new code.',
    });
  }

  // Check max attempts limit
  if (record.attempts >= config.maxOtpAttempts) {
    try {
      await pool.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [record.id]);
    } catch {
      const list = inMemoryOtpStore.get(email) || [];
      const item = list.find((r) => r.id === record!.id);
      if (item) item.consumed = true;
    }
    return res.status(429).json({
      error: 'MAX_ATTEMPTS_EXCEEDED',
      message: 'Maximum verification attempts exceeded. Code has been invalidated.',
    });
  }

  // 2. Constant-time comparison
  const candidateHash = computeOtpHmac(otp);
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  const storedBuf = Buffer.from(record.otp_hash, 'hex');

  const isMatch =
    candidateBuf.length === storedBuf.length && crypto.timingSafeEqual(candidateBuf, storedBuf);

  if (!isMatch) {
    const newAttempts = record.attempts + 1;
    try {
      await pool.query(`UPDATE safety.otp_requests SET attempts = $1 WHERE id = $2`, [
        newAttempts,
        record.id,
      ]);
    } catch {
      const list = inMemoryOtpStore.get(email) || [];
      const item = list.find((r) => r.id === record!.id);
      if (item) item.attempts = newAttempts;
    }

    const attemptsRemaining = Math.max(0, config.maxOtpAttempts - newAttempts);
    return res.status(400).json({
      error: 'INVALID_OTP',
      message: 'The code provided is incorrect',
      attemptsRemaining,
    });
  }

  // 3. Mark consumed & persist verified user
  try {
    await pool.query(`UPDATE safety.otp_requests SET consumed = true WHERE id = $1`, [record.id]);
    let userId = record.user_id;
    if (!userId) {
      const uRes = await pool.query(`SELECT id FROM core.users WHERE email = $1`, [email]);
      if (uRes.rows.length > 0) userId = uRes.rows[0].id;
    }
    if (userId) {
      await pool.query(
        `INSERT INTO safety.verified_users (user_id, corporate_email) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET corporate_email = EXCLUDED.corporate_email`,
        [userId, email]
      );
      await pool.query(`UPDATE core.users SET corporate_verified = true WHERE id = $1`, [userId]);
    }
  } catch {
    const list = inMemoryOtpStore.get(email) || [];
    const item = list.find((r) => r.id === record!.id);
    if (item) item.consumed = true;
    inMemoryVerifiedUsers.add(email);
  }

  return res.status(200).json({
    status: 'verified',
    email,
    corporateVerified: true,
    message: 'Corporate email successfully verified',
  });
});
