import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import { pool } from '../db/pool';
import { config } from '../config';
import { AuthUser, WsTicket } from '../types';

export const ticketRouter = Router();

// In-memory single-use ticket store (ticket -> WsTicket)
export const ticketStore = new Map<string, WsTicket>();

// Periodic cleanup of expired tickets
setInterval(() => {
  const now = Date.now();
  for (const [ticket, data] of ticketStore.entries()) {
    if (data.expiresAt < now) {
      ticketStore.delete(ticket);
    }
  }
}, 10000).unref();

export function redeemTicket(ticket: string): WsTicket | null {
  const data = ticketStore.get(ticket);
  if (!data) return null;
  ticketStore.delete(ticket); // strictly single-use
  if (data.expiresAt < Date.now()) return null;
  return data;
}

// Mirrors services/auth requireVerified: true once the user completed corporate email OTP.
export function isCorporateVerified(user: Pick<AuthUser, 'corporateVerified'> | null | undefined): boolean {
  return Boolean(user && user.corporateVerified);
}

export function sendUnverified(res: Response) {
  return res.status(403).json({
    error: {
      code: 'UNVERIFIED_CORPORATE_EMAIL',
      message: 'Account requires corporate email OTP verification',
      details: {},
    },
  });
}

export function verifyJwtToken(token: string): AuthUser | null {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    if (typeof payload === 'string') return null;
    const resolvedId = Number(payload.id ?? payload.userId ?? payload.sub);
    if (!Number.isInteger(resolvedId) || resolvedId <= 0) {
      return null;
    }
    return {
      id: resolvedId,
      sessionExpires: payload.exp ? payload.exp * 1000 : undefined,
      email: payload.email,
      role: payload.role || 'employee',
      companyId: Number(payload.companyId ?? payload.company_id) || null,
      corporateVerified: payload.corporateVerified === true || payload.verified === true,
    };
  } catch {
    return null;
  }
}

// Generate single-use 30-second ticket for WebSocket handshake
ticketRouter.post('/ticket', (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Bearer token required' });
  }

  const token = authHeader.split(' ')[1];
  const user = verifyJwtToken(token);
  if (!user) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or expired token' });
  }

  if (!isCorporateVerified(user)) {
    return sendUnverified(res);
  }

  if (user.role === 'admin' && !user.companyId) return res.sendStatus(403);
  const ticket = uuidv4();
  const expiresAt = Date.now() + config.wsTicketTtlSec * 1000;

  ticketStore.set(ticket, {
    ticket,
    sessionExpires: user.sessionExpires,
    userId: user.id,
    email: user.email,
    role: user.role,
    companyId: user.companyId,
    corporateVerified: user.corporateVerified,
    expiresAt,
  });

  return res.status(201).json({
    ticket,
    expiresIn: config.wsTicketTtlSec,
    expiresAt: new Date(expiresAt).toISOString(),
  });
});

export async function currentAdmin(user: AuthUser) {
  if (!user.companyId) return false;
  const result = await pool.query(
    "SELECT FROM core.users WHERE id=$1 AND company_id=$2 AND role='admin' AND corporate_verified",
    [user.id, user.companyId]
  );
  return !!result.rowCount;
}
