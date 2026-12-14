import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { sosService } from '../services/sosService';
import { authenticate, currentUser, requireRole } from '../middleware/auth';
import { canAccessTrip, getTrip } from '../services/tripRegistry';

export const sosRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

const TriggerSosSchema = z
  .object({
    tripId: z.number().int().positive().optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    note: z.string().max(500).optional(),
  })
  // A lone lat or lng used to be dropped silently, so responders got "no GPS position" for a
  // client that believed it had sent one. Reject it so the client bug surfaces instead.
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), {
    message: 'lat and lng must be sent together',
  });

const ResolveSosSchema = z.object({ note: z.string().trim().min(3).max(1000) });

sosRouter.use(authenticate);

/** POST /sos: manual SOS. If a tripId is given the caller must be a participant of that trip. */
sosRouter.post(
  '/',
  wrap(async (req, res) => {
    const user = currentUser(res);
    const parsed = TriggerSosSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_INPUT', message: parsed.error.issues[0].message });
    const { tripId, lat, lng, note } = parsed.data;

    let companyId = user.companyId;
    if (tripId) {
      const trip = await getTrip(tripId);
      if (!trip) return res.status(404).json({ error: 'TRIP_NOT_FOUND', message: 'Trip does not exist' });
      if (!(await canAccessTrip(trip, user))) {
        return res.status(403).json({ error: 'FORBIDDEN', message: 'Not a participant of this trip' });
      }
      companyId = trip.companyId ?? companyId;
    }

    const { event, created } = await sosService.triggerSos({
      tripId: tripId ?? null, userId: user.id, companyId, trigger: 'manual', lat, lng, note,
    });
    return res.status(created ? 201 : 200).json({
      status: created ? 'created' : 'already_open',
      event,
      message: 'Emergency SOS active. Your company safety coordinators have been alerted.',
    });
  })
);

/** GET /sos/mine: caller's open/acknowledged SOS events. */
sosRouter.get(
  '/mine',
  wrap(async (_req, res) => {
    const events = await sosService.getMyOpenEvents(currentUser(res).id);
    res.json({ count: events.length, events });
  })
);

/** GET /sos/active: company admin view of open/acknowledged events. */
sosRouter.get(
  '/active',
  requireRole('admin'),
  wrap(async (_req, res) => {
    const events = await sosService.getActiveEvents(currentUser(res).companyId);
    res.json({ count: events.length, events });
  })
);

sosRouter.post(
  '/:id/ack',
  requireRole('admin'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'INVALID_ID', message: 'Invalid SOS id' });
    const event = await sosService.acknowledgeSos(id, currentUser(res).companyId);
    if (!event) return res.status(404).json({ error: 'NOT_FOUND', message: 'No open SOS with this id in your company' });
    res.json({ status: 'acknowledged', event });
  })
);

sosRouter.post(
  '/:id/resolve',
  requireRole('admin'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'INVALID_ID', message: 'Invalid SOS id' });
    const parsed = ResolveSosSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_NOTE', message: 'Resolution note (3-1000 chars) required' });
    const user = currentUser(res);
    const event = await sosService.resolveSos(id, user.id, user.companyId, parsed.data.note);
    if (!event) return res.status(404).json({ error: 'NOT_FOUND', message: 'No unresolved SOS with this id in your company' });
    res.json({ status: 'resolved', event });
  })
);
