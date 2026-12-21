import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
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
    const payload = jwt.verify(token, config.jwtSecret) as any;
    const resolvedId = Number(payload.id ?? payload.userId ?? payload.sub);
    if (!Number.isInteger(resolvedId) || resolvedId <= 0) {
      return null;
    }
    return {
      id: resolvedId,
      email: payload.email,
      role: payload.role || 'employee',
      companyId: payload.companyId ?? payload.company_id ?? null,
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

  const ticket = uuidv4();
  const expiresAt = Date.now() + config.wsTicketTtlSec * 1000;

  ticketStore.set(ticket, {
    ticket,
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
