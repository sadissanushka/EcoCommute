import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { config } from '../config';
import { WsTicket } from '../types';
import { authenticate, currentUser, verifyJwtToken } from '../middleware/auth';

export { verifyJwtToken };

export const ticketRouter = Router();

/** Single-use, short-lived tickets so the JWT never appears in a WebSocket URL. */
export const ticketStore = new Map<string, WsTicket>();

setInterval(() => {
  const now = Date.now();
  for (const [ticket, data] of ticketStore.entries()) {
    if (data.expiresAt < now) ticketStore.delete(ticket);
  }
}, 10000).unref();

export function redeemTicket(ticket: string): WsTicket | null {
  const data = ticketStore.get(ticket);
  if (!data) return null;
  ticketStore.delete(ticket);
  return data.expiresAt < Date.now() ? null : data;
}

ticketRouter.post('/ticket', authenticate, (_req: Request, res: Response) => {
  const user = currentUser(res);
  const ticket = randomUUID();
  const expiresAt = Date.now() + config.wsTicketTtlSec * 1000;
  ticketStore.set(ticket, { ticket, user, expiresAt });
  return res.status(201).json({
    ticket,
    expiresIn: config.wsTicketTtlSec,
    expiresAt: new Date(expiresAt).toISOString(),
  });
});
