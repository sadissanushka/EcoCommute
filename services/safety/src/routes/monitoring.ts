import { Router } from 'express';
import { z } from 'zod';
import { secure } from './access';
import { filters } from './tracking';
import { pool } from '../db/pool';

export const monitoringRouter = Router();
const query = filters.extend({
  status: z.enum(['active', 'open', 'acknowledged', 'resolved', 'all']).default('active'),
  trigger: z.enum(['manual', 'auto_anomaly', 'deviation']).optional(),
  key: z
    .string()
    .regex(/^(sos|deviation)-[0-9]+$/)
    .optional(),
});

// A warning is active until the next transition for that trip. Recovery never closes an SOS.
const incidents = `WITH transitions AS (
 SELECT a.*,lead(a.id) OVER(PARTITION BY a.trip_id ORDER BY a.id) AS successor
 FROM safety.anomaly_log a JOIN core.trips t ON t.id=a.trip_id
 WHERE t.company_id=$1 AND a.level IN ('warning','admin_alert','normal','auto_sos')
), incidents AS (
 SELECT 'sos-'||e.id AS key,e.id,e.trip_id,u.full_name,e.trigger,'sos' AS level,e.status,
 e.created_at,e.acknowledged_at,e.resolved_at,e.note,e.resolution_note,ST_X(e.geom) lng,ST_Y(e.geom) lat,
 d.distance_m, ST_X(d.geom) deviation_lng,ST_Y(d.geom) deviation_lat
 FROM safety.sos_events e JOIN core.users u ON u.id=e.user_id
 LEFT JOIN LATERAL (SELECT geom,distance_m,level FROM transitions WHERE trip_id=e.trip_id AND
 (details->>'eventId'=e.id::text OR (e.trigger='manual' AND created_at<=e.created_at))
 ORDER BY id DESC LIMIT 1) d ON d.level<>'normal'
 WHERE e.company_id=$1
 UNION ALL
 SELECT 'deviation-'||a.id,a.id,a.trip_id,u.full_name,'deviation',a.level,
 CASE WHEN successor IS NULL AND level<>'normal' THEN 'open' ELSE 'resolved' END,
 a.created_at,NULL,NULL,NULL,NULL,ST_X(a.geom),ST_Y(a.geom),a.distance_m,ST_X(a.geom),ST_Y(a.geom)
 FROM transitions a LEFT JOIN core.users u ON u.id=a.user_id WHERE level<>'auto_sos'
)`;

monitoringRouter.get(
  '/incidents',
  ...secure(async (req, res) => {
    const user = res.locals.user;
    if (user.role !== 'admin' || !user.companyId) return res.sendStatus(403);
    const parsed = query.safeParse(req.query);
    if (!parsed.success) return res.sendStatus(400);
    const { status, trigger, tripId, from, to, limit, offset, key } = parsed.data;
    const {
      rows: [snapshot],
    } = await pool.query(
      incidents +
        `,
 page AS (SELECT * FROM incidents WHERE
   ($2='all' OR status=$2 OR ($2='active' AND status<>'resolved'))
   AND ($3::text IS NULL OR trigger=$3) AND ($4::bigint IS NULL OR trip_id=$4)
   AND ($5::timestamptz IS NULL OR created_at>=$5) AND ($6::timestamptz IS NULL OR created_at<$6)
   AND ($9::text IS NULL OR key=$9)
   ORDER BY created_at DESC,key LIMIT $7 OFFSET $8)
 SELECT count(*) FILTER(WHERE level='sos' AND status<>'resolved')::int active,
 count(*) FILTER(WHERE level='sos' AND status='open')::int pending,
 count(*) FILTER(WHERE level='warning' AND status='open')::int warnings,
 count(*) FILTER(WHERE level='admin_alert' AND status='open')::int alerts,
 count(*) FILTER(WHERE level='sos' AND (resolved_at AT TIME ZONE 'Asia/Colombo')::date=(now() AT TIME ZONE 'Asia/Colombo')::date)::int today,
 coalesce((SELECT json_agg(page ORDER BY created_at DESC,key) FROM page),'[]') items FROM incidents`,
      [user.companyId, status, trigger, tripId, from, to, limit, offset, key]
    );
    const { items, ...summary } = snapshot;
    res.json({ items, summary, limit, offset });
  })
);
