import { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * Fixed-window, per-client-IP request limiter.
 *
 * State lives in this process. That is enough for the single safety-service container the
 * compose stack runs; with several replicas each one enforces its own window, so the effective
 * limit is max x replicas (documented as a known limitation). The client IP is req.ip, which is
 * only taken from X-Forwarded-For when the hop is trusted (app 'trust proxy', see server.ts).
 */
export interface RateLimitOptions {
  /** Label used in the 429 body and to keep limiters on different routes independent. */
  name: string;
  windowMs: number;
  max: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

interface Window {
  count: number;
  resetAt: number;
}

/** Above this many tracked clients, expired windows are swept on the next request. */
const SWEEP_THRESHOLD = 10_000;

export function createRateLimiter(opts: RateLimitOptions): RequestHandler & { reset: () => void } {
  const now = opts.now ?? Date.now;
  const windows = new Map<string, Window>();

  const sweep = (t: number) => {
    for (const [key, w] of windows) if (w.resetAt <= t) windows.delete(key);
  };

  const handler = (req: Request, res: Response, next: NextFunction) => {
    if (opts.max <= 0) return next(); // 0 disables the limiter
    const t = now();
    if (windows.size > SWEEP_THRESHOLD) sweep(t);

    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + opts.windowMs };
      windows.set(key, w);
    }
    w.count += 1;

    res.setHeader('RateLimit-Limit', String(opts.max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, opts.max - w.count)));
    if (w.count > opts.max) {
      const retryAfterSec = Math.max(1, Math.ceil((w.resetAt - t) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'RATE_LIMIT_EXCEEDED',
        message: `Too many ${opts.name} requests from this network. Try again in ${retryAfterSec} s.`,
        retryAfterSec,
      });
    }
    return next();
  };

  return Object.assign(handler, { reset: () => windows.clear() });
}
