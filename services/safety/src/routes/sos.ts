import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { sosService } from '../services/sosService';
import { secure, canAccess } from './access';
export const sosRouter = Router();
const TriggerSosSchema = z
  .object({
    tripId: z.number().int().positive().optional(),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    note: z.string().max(500).optional(),
  })
  .strict()
  .refine(
    (data) =>
      (data.lat === undefined && data.lng === undefined) ||
      (data.lat !== undefined && data.lng !== undefined),
    { message: 'Both lat and lng must be provided together when sharing coordinates' }
  );

const ResolveSosSchema = z.object({
  note: z.string().trim().min(3).max(1000),
});

/**
 * POST /sos
 * Triggers manual emergency SOS event.
 */
sosRouter.post(
  '/',
  ...secure(async (req: Request, res: Response) => {
    const user = res.locals.user;
    const parseResult = TriggerSosSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({ error: 'INVALID_INPUT', message: parseResult.error.message });
    }

    const { tripId, lat, lng, note } = parseResult.data;

    if (tripId && !(await canAccess(user, tripId))) return res.status(403).json({ error: 'FORBIDDEN' });
    const event = await sosService.triggerSos({
      tripId,
      userId: user.id,
      trigger: 'manual',
      lat,
      lng,
      companyId: user.companyId,
      note,
    });

    return res.status(201).json({
      status: 'success',
      event,
      message: 'Emergency SOS recorded.',
    });
  })
);

/**
 * POST /sos/:id/ack
 * Acknowledges open SOS event (Admin only, scoped to corporate tenant).
 */
sosRouter.post(
  '/:id/ack',
  ...secure(async (req: Request, res: Response) => {
    const user = res.locals.user;
    if (user.role !== 'admin') {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Only safety administrators can acknowledge SOS events',
      });
    }

    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'INVALID_ID', message: 'Invalid SOS event ID' });
    }

    const result = await sosService.changeStatus(id, {
      id: user.id,
      role: user.role,
      companyId: user.companyId,
    });
    if (result === 'FORBIDDEN') {
      return res
        .status(403)
        .json({ error: 'FORBIDDEN', message: 'SOS event belongs to another organization' });
    }
    if (!result) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'SOS event not found' });
    }

    return res.status(200).json({ status: 'acknowledged', event: result });
  })
);

/**
 * POST /sos/:id/resolve
 * Resolves SOS event with incident resolution note (Admin or original reporter).
 */
sosRouter.post(
  '/:id/resolve',
  ...secure(async (req: Request, res: Response) => {
    const user = res.locals.user;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'INVALID_ID', message: 'Invalid SOS event ID' });
    }

    const parseResult = ResolveSosSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({ error: 'INVALID_NOTE', message: 'Resolution note required' });
    }

    const result = await sosService.changeStatus(
      id,
      { id: user.id, role: user.role, companyId: user.companyId },
      parseResult.data.note
    );
    if (result === 'FORBIDDEN') {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'You do not have permission to resolve this SOS event',
      });
    }
    if (!result) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'SOS event not found' });
    }

    return res.status(200).json({ status: 'resolved', event: result });
  })
);

/**
 * GET /sos/active
 * Lists open/acknowledged SOS events (company-wide for admins, own alerts only for non-admins).
 */
sosRouter.get(
  '/active',
  ...secure(async (req: Request, res: Response) => {
    const user = res.locals.user;
    const events =
      user.role === 'admin'
        ? await sosService.getActiveEvents(user.companyId ?? undefined)
        : await sosService.getActiveEvents(undefined, user.id);
    return res.status(200).json({ count: events.length, events });
  })
);
