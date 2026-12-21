import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

function resolveJwtSecret(): string {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length > 0) {
    return process.env.JWT_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_SECRET environment variable must be set in production');
  }
  return 'dev-only-jwt-secret-not-for-production';
}

export const JWT_SECRET = resolveJwtSecret();

export interface AuthenticatedUser {
  userId: number;
  email: string;
  role: 'employee' | 'driver' | 'admin' | 'policymaker';
  companyId?: number;
  corporateVerified: boolean;
  verified: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Missing or invalid Authorization header',
        details: {},
      },
    });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as any;
    const resolvedUserId = Number(decoded.userId ?? decoded.sub);
    if (!Number.isInteger(resolvedUserId) || resolvedUserId <= 0) {
      res.status(401).json({
        error: { code: 'INVALID_TOKEN', message: 'Token missing valid user identity', details: {} },
      });
      return;
    }
    req.user = {
      userId: resolvedUserId,
      email: decoded.email,
      role: decoded.role || 'employee',
      companyId: decoded.companyId,
      corporateVerified: decoded.corporateVerified === true,
      verified: decoded.verified === true,
    };
    next();
  } catch (err: any) {
    res.status(401).json({
      error: {
        code: 'INVALID_TOKEN',
        message: 'Token verification failed or token expired',
        details: process.env.NODE_ENV === 'production' ? {} : { reason: err.message },
      },
    });
  }
}

export function requireRole(allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Insufficient permissions to perform this action',
          details: { requiredRoles: allowedRoles },
        },
      });
      return;
    }
    next();
  };
}

// Mirrors services/auth requireVerified: wallet balance, history and top-ups are
// limited to accounts that completed corporate email OTP verification.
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
