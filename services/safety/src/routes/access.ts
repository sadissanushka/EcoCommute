import { RequestHandler } from 'express';
import { AuthUser } from '../types';
import { currentAdmin, verifyJwtToken, isCorporateVerified, sendUnverified } from './ticket';
import { roomManager } from '../websocket/rooms';

export const authenticate: RequestHandler = async (req, res, next) => {
  const header = req.headers.authorization;
  const user = header?.startsWith('Bearer ') ? verifyJwtToken(header.slice(7)) : null;
  if (!user) return res.status(401).json({ error: 'UNAUTHORIZED' });
  if (!isCorporateVerified(user)) return sendUnverified(res);
  if (user.role === 'admin') {
    try {
      if (!(await currentAdmin(user))) return res.status(403).json({ error: 'FORBIDDEN' });
    } catch {
      return res.status(503).json({ error: 'SAFETY_UNAVAILABLE' });
    }
  }
  res.set('Cache-Control', 'no-store');
  res.locals.user = user;
  next();
};
export const secure = (handler: RequestHandler): RequestHandler[] => [
  authenticate,
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(() =>
      res
        .status(503)
        .json({ error: 'SAFETY_UNAVAILABLE', message: 'Unable to complete safety request. Please retry.' })
    );
  },
];
export async function canAccess(user: AuthUser, id: number) {
  return Number.isSafeInteger(id) && id > 0 && roomManager.authorizeTripJoin(id, user);
}
