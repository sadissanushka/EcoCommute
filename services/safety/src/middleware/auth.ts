import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AuthUser, UserRole } from '../types';

const ROLES: UserRole[] = ['employee', 'driver', 'admin', 'policymaker'];

/**
 * Verifies a JWT issued by auth-service and normalises its claims.
 * Tokens missing a numeric user id, a known role or a company id are rejected rather than
 * defaulted, so a malformed token can never land in another company's data.
 */
export function verifyJwtToken(token: string): AuthUser | null {
  try {
    const payload = jwt.verify(token, config.jwtSecret) as Record<string, unknown>;
    const id = Number(payload.userId ?? payload.id ?? payload.sub);
    const companyId = Number(payload.companyId ?? payload.company_id);
    const role = payload.role as UserRole;
    if (!Number.isInteger(id) || id <= 0) return null;
    if (!Number.isInteger(companyId) || companyId <= 0) return null;
    if (!ROLES.includes(role)) return null;
    return { id, email: String(payload.email ?? ''), role, companyId };
  } catch {
    return null;
  }
}

/** Expiry (ms since epoch) of an already-verified JWT, or null when it carries no exp claim. */
export function jwtExpiryMs(token: string): number | null {
  const payload = jwt.decode(token) as { exp?: unknown } | null;
  return payload && typeof payload.exp === 'number' ? payload.exp * 1000 : null;
}

export function authenticate(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Bearer token required' });
  }
  const user = verifyJwtToken(header.slice(7));
  if (!user) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or expired token' });
  }
  res.locals.user = user;
  next();
}

export function requireRole(...roles: UserRole[]) {
  return (_req: Request, res: Response, next: NextFunction) => {
    const user = res.locals.user as AuthUser | undefined;
    if (!user || !roles.includes(user.role)) {
      return res.status(403).json({ error: 'FORBIDDEN', message: `Requires role: ${roles.join(' or ')}` });
    }
    next();
  };
}

export function currentUser(res: Response): AuthUser {
  return res.locals.user as AuthUser;
}
