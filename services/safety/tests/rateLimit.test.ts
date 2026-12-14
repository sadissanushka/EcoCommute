import express from 'express';
import request from 'supertest';
import { app } from '../src/server';
import { config } from '../src/config';
import { createRateLimiter } from '../src/middleware/rateLimit';
import { otpConfirmLimiter, otpRequestLimiter } from '../src/routes/otp';

describe('createRateLimiter', () => {
  let clock = 0;
  const limiter = createRateLimiter({ name: 'test', windowMs: 60_000, max: 3, now: () => clock });
  const mini = express();
  mini.set('trust proxy', 'loopback');
  mini.get('/', limiter, (_req, res) => res.json({ ok: true }));
  const hit = (ip: string) => request(mini).get('/').set('X-Forwarded-For', ip);

  beforeEach(() => {
    clock = 1_000_000;
    limiter.reset();
  });

  it('allows max requests per window, then answers 429 with Retry-After', async () => {
    for (let i = 0; i < 3; i++) {
      const ok = await hit('203.0.113.1');
      expect(ok.status).toBe(200);
      expect(ok.headers['ratelimit-remaining']).toBe(String(2 - i));
    }
    clock += 15_000;
    const blocked = await hit('203.0.113.1');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe('RATE_LIMIT_EXCEEDED');
    expect(blocked.headers['retry-after']).toBe('45');
    expect(blocked.body.retryAfterSec).toBe(45);
  });

  it('counts each client IP separately', async () => {
    for (let i = 0; i < 4; i++) await hit('203.0.113.1');
    expect((await hit('203.0.113.1')).status).toBe(429);
    expect((await hit('203.0.113.2')).status).toBe(200);
  });

  it('opens a fresh window once the old one has elapsed', async () => {
    for (let i = 0; i < 4; i++) await hit('203.0.113.1');
    clock += 60_000;
    const res = await hit('203.0.113.1');
    expect(res.status).toBe(200);
    expect(res.headers['ratelimit-remaining']).toBe('2');
  });

  it('ignores X-Forwarded-For from an untrusted hop', async () => {
    const strict = express();
    strict.set('trust proxy', false);
    const l = createRateLimiter({ name: 'strict', windowMs: 60_000, max: 1, now: () => clock });
    strict.get('/', l, (_req, res) => res.json({ ok: true }));
    expect((await request(strict).get('/').set('X-Forwarded-For', '198.51.100.1')).status).toBe(200);
    // A different spoofed address does not buy a new budget: the socket address is the key.
    expect((await request(strict).get('/').set('X-Forwarded-For', '198.51.100.2')).status).toBe(429);
  });

  it('max 0 disables the limiter', async () => {
    const off = express();
    const l = createRateLimiter({ name: 'off', windowMs: 60_000, max: 0 });
    off.get('/', l, (_req, res) => res.json({ ok: true }));
    for (let i = 0; i < 5; i++) expect((await request(off).get('/')).status).toBe(200);
  });
});

/**
 * Through the real app. Malformed bodies are used on purpose: the limiter runs before validation,
 * so they count against the budget without touching the database or the mailer.
 */
describe('OTP endpoints are rate limited per client IP', () => {
  beforeEach(() => {
    otpRequestLimiter.reset();
    otpConfirmLimiter.reset();
  });

  it(`/otp/request allows ${config.otpIpRequestMax} calls per window, shared across both mount points`, async () => {
    const ip = '203.0.113.10';
    for (let i = 0; i < config.otpIpRequestMax; i++) {
      const path = i % 2 ? '/otp/request' : '/safety/otp/request';
      const res = await request(app).post(path).set('X-Forwarded-For', ip).send({ email: 'not-an-email' });
      expect(res.status).toBe(400);
    }
    const blocked = await request(app).post('/otp/request').set('X-Forwarded-For', ip).send({ email: 'not-an-email' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    const other = await request(app).post('/otp/request').set('X-Forwarded-For', '203.0.113.11').send({ email: 'x' });
    expect(other.status).toBe(400);
  });

  it(`/otp/confirm allows ${config.otpIpConfirmMax} calls per window, independently of /otp/request`, async () => {
    const ip = '203.0.113.20';
    for (let i = 0; i < config.otpIpRequestMax + 1; i++) {
      await request(app).post('/otp/request').set('X-Forwarded-For', ip).send({ email: 'x' });
    }
    for (let i = 0; i < config.otpIpConfirmMax; i++) {
      const res = await request(app).post('/otp/confirm').set('X-Forwarded-For', ip).send({ email: 'x', otp: '1' });
      expect(res.status).toBe(400);
    }
    const blocked = await request(app).post('/otp/confirm').set('X-Forwarded-For', ip).send({ email: 'x', otp: '1' });
    expect(blocked.status).toBe(429);
  });
});
