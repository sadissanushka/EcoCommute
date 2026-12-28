import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { loadRouteBoundary } from '../websocket/handler';
import { secure, canAccess } from './access';

import { resolveShuttle } from '../services/shuttle';
export const trackingRouter = Router();
trackingRouter.post(
  '/shuttles/:id',
  ...secure(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(400);
    const tripId = await resolveShuttle(id, res.locals.user);
    if (!tripId) return res.sendStatus(403);
    res.json({ tripId });
  })
);
for (const kind of ['latest', 'corridor']) {
  trackingRouter.get(
    '/' + kind + '/:tripId',
    ...secure(async (req, res) => {
      const tripId = Number(req.params.tripId);
      if (!(await canAccess(res.locals.user, tripId))) return res.sendStatus(403);
      if (kind === 'corridor')
        return res.json({
          tripId,
          coordinates: (await loadRouteBoundary(tripId)).map(([lng, lat]) => ({ lat, lng })),
        });
      const { rows } = await pool.query(
        `SELECT ST_X(geom) lng,ST_Y(geom) lat, recorded_at AS "recordedAt",accuracy_m AS accuracy
     FROM safety.tracking_points WHERE trip_id=$1 ORDER BY recorded_at DESC LIMIT 1`,
        [tripId]
      );
      res.json({ tripId, location: rows[0] ?? null });
    })
  );
}
export const filters = z.object({
  tripId: z.coerce.number().int().positive().safe().optional(),
  limit: z.coerce.number().int().positive().max(100).default(25),
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
trackingRouter.get(
  '/anomalies/:tripId?',
  ...secure(async (req, res) => {
    const query = filters
      .extend({
        level: z.enum(['warning', 'admin_alert', 'auto_sos', 'normal', 'stall', 'trip_end']).optional(),
      })
      .safeParse({ ...req.query, tripId: req.params.tripId ?? req.query.tripId });
    if (!query.success) return res.sendStatus(400);
    const { tripId, level, from, to, limit, offset } = query.data;
    const user = res.locals.user;
    if (tripId ? !(await canAccess(user, tripId)) : user.role !== 'admin') return res.sendStatus(403);
    const { rows } = await pool.query(
      `SELECT a.id,a.trip_id,a.user_id,a.level,a.distance_m,a.details,a.created_at,ST_X(a.geom) lng,ST_Y(a.geom) lat
  FROM safety.anomaly_log a JOIN core.trips t ON t.id=a.trip_id WHERE t.company_id=$1
  AND ($2::bigint IS NULL OR a.trip_id=$2) AND ($3::text IS NULL OR a.level=$3)
  AND ($4::timestamptz IS NULL OR a.created_at>=$4) AND ($5::timestamptz IS NULL OR a.created_at<$5)
  ORDER BY a.id DESC LIMIT $6 OFFSET $7`,
      [user.companyId, tripId, level, from, to, limit, offset]
    );
    res.json({ items: rows, limit, offset });
  })
);
