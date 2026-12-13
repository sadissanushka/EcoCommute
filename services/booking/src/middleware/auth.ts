import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { isCorporateVerified } from '../services/corporateVerification';
import { womenOnlyDecision } from '../services/womenOnlyPolicy';

export type UserRole = 'employee' | 'driver' | 'admin' | 'policymaker';

export interface JwtUserPayload {
  sub: string;
  userId: number;
  email: string;
  role: UserRole;
  companyId: number | null;
  corporateVerified: boolean;
  verified: boolean;
  iat?: number;
  exp?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: JwtUserPayload;
    }
  }
}

const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-jwt-key-for-dev-change-in-prod-2026!';

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;
  const parts = authHeader.split(' ');
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
    return parts[1];
  }
  return null;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Missing or malformed Authorization header with Bearer token',
        details: {},
      },
    });
    return;
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET) as JwtUserPayload;
    req.user = payload;
    next();
  } catch (err: any) {
    res.status(401).json({
      error: {
        code: 'INVALID_TOKEN',
        message: err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token',
        details: { reason: err.message },
      },
    });
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: {} },
      });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: `Access denied. Requires one of roles: [${allowedRoles.join(', ')}]`,
          details: { currentRole: req.user.role, requiredRoles: allowedRoles },
        },
      });
      return;
    }

    next();
  };
}

/**
 * Module 4: only employees who have verified their corporate email by OTP may book shuttle seats.
 * The flag is read from core.users rather than the JWT claim, because an access token issued before
 * verification keeps the old claim until it is refreshed. Must run after requireAuth.
 * Safety endpoints (SOS) live in safety-service and are never gated by this.
 */
export async function requireCorporateVerified(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: {} },
    });
    return;
  }

  try {
    if (!(await isCorporateVerified(req.user.userId))) {
      res.status(403).json({
        error: {
          code: 'UNVERIFIED_CORPORATE_EMAIL',
          message: 'Verify your corporate email before booking a seat',
          details: {},
        },
      });
      return;
    }
    next();
  } catch (err: any) {
    console.error('[BookingService] Corporate verification lookup failed:', err.message);
    res.status(503).json({
      error: { code: 'VERIFICATION_CHECK_FAILED', message: 'Could not confirm verification status', details: {} },
    });
  }
}

/**
 * Module 4: refuses seat bookings, holds and waitlist joins on a women-only shuttle trip (route
 * param :id) for users who are not eligible. Unknown trips fall through so the route handler
 * returns its usual 404. Must run after requireAuth.
 */
export async function requireWomenOnlyEligibility(req: Request, res: Response, next: NextFunction): Promise<void> {
  const tripId = parseInt(req.params.id, 10);
  if (!req.user || isNaN(tripId)) {
    next();
    return;
  }

  try {
    if ((await womenOnlyDecision(tripId, req.user.userId)) === 'not_eligible') {
      res.status(403).json({
        error: {
          code: 'WOMEN_ONLY_TRIP',
          message: 'This shuttle trip is reserved for women commuters',
          details: { tripId },
        },
      });
      return;
    }
    next();
  } catch (err: any) {
    console.error('[BookingService] Women-only eligibility lookup failed:', err.message);
    res.status(503).json({
      error: { code: 'ELIGIBILITY_CHECK_FAILED', message: 'Could not confirm trip eligibility', details: {} },
    });
  }
}
