import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';

export interface RoutingJwtUser {
  userId: number;
  email: string;
  role: string;
  companyId?: number | null;
  corporateVerified: boolean;
  verified: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: RoutingJwtUser;
    }
  }
}

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.trim().length === 0) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('FATAL: JWT_SECRET environment variable must be set in production.');
    }
    return 'test-jwt-secret-routing-engine-dev';
  }
  return secret;
}

function base64UrlDecode(segment: string): Buffer {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? 0 : 4 - (normalized.length % 4);
  return Buffer.from(normalized + '='.repeat(pad), 'base64');
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function verifyHs256Jwt(token: string): RoutingJwtUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    if (header.alg !== 'HS256') return null;

    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', getJwtSecret()).update(`${headerB64}.${payloadB64}`).digest()
    );

    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    const actualBuf = Buffer.from(sigB64, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
      return null;
    }

    const rawId = payload.userId ?? payload.id ?? payload.sub;
    const userId = Number(rawId);
    if (!Number.isFinite(userId) || userId <= 0) {
      return null;
    }

    return {
      userId,
      email: String(payload.email || ''),
      role: String(payload.role || 'employee'),
      companyId: payload.companyId ?? payload.company_id ?? null,
      corporateVerified: payload.corporateVerified === true,
      verified: payload.verified === true,
    };
  } catch {
    return null;
  }
}

// Test fixtures are verified commuters unless a test explicitly passes corporateVerified: false.
export function signTestJwt(payload: {
  userId: number;
  email: string;
  role?: string;
  companyId?: number;
  corporateVerified?: boolean;
}): string {
  const corporateVerified = payload.corporateVerified ?? true;
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = base64UrlEncode(
    Buffer.from(
      JSON.stringify({
        sub: String(payload.userId),
        userId: payload.userId,
        email: payload.email,
        role: payload.role || 'employee',
        companyId: payload.companyId ?? 1,
        corporateVerified,
        verified: corporateVerified,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    )
  );
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', getJwtSecret()).update(`${header}.${body}`).digest()
  );
  return `${header}.${body}.${sig}`;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Authorization header with Bearer token is required',
      code: 'UNAUTHORIZED',
    });
    return;
  }

  const token = authHeader.slice(7).trim();
  const user = verifyHs256Jwt(token);
  if (!user) {
    res.status(401).json({
      error: 'Invalid or expired authentication token',
      code: 'INVALID_TOKEN',
    });
    return;
  }

  req.user = user;
  next();
}

// Mirrors services/auth requireVerified: carpool ride offers/requests and matching
// are limited to accounts that completed corporate email OTP verification.
export function requireVerified(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
        details: {},
      },
    });
    return;
  }

  if (!req.user.verified && !req.user.corporateVerified) {
    res.status(403).json({
      error: {
        code: 'UNVERIFIED_CORPORATE_EMAIL',
        message: 'Account requires corporate email OTP verification',
        details: {},
      },
    });
    return;
  }

  next();
}
