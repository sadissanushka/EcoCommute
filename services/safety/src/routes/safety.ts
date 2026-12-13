import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { authenticate, currentUser, requireRole } from '../middleware/auth';
import { CoreTrip, canAccessTrip, getTrip, resolveShuttleTrip } from '../services/tripRegistry';
import { getCorridor, publishCorridor } from '../services/corridorService';
import { resetTripStreams } from '../services/anomalyService';
import { config } from '../config';

export const safetyRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

const positiveId = (v: string) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

safetyRouter.use(authenticate);

/** Loads a core trip by id (or via shuttle id) and enforces participant/admin access. */
async function loadAuthorisedTrip(req: Request, res: Response, viaShuttle = false): Promise<CoreTrip | null> {
  const id = positiveId(req.params.tripId);
  if (!id) {
    res.status(400).json({ error: 'INVALID_ID', message: 'Trip id must be a positive integer' });
    return null;
  }
  const trip = viaShuttle ? await resolveShuttleTrip(id) : await getTrip(id);
  if (!trip) {
    res.status(404).json({ error: 'TRIP_NOT_FOUND', message: 'Trip does not exist' });
    return null;
  }
  if (!(await canAccessTrip(trip, currentUser(res)))) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Not a participant of this trip' });
    return null;
  }
  return trip;
}

// ---------------------------------------------------------------- Corridors

async function corridorResponse(trip: CoreTrip, res: Response) {
  const corridor = await getCorridor(trip.id);
  if (!corridor) {
    return res.status(404).json({
      error: 'CORRIDOR_NOT_PUBLISHED',
      message: 'No planned route has been published for this trip; deviation detection is inactive.',
      tripId: trip.id,
      shuttleTripId: trip.shuttleTripId,
    });
  }
  return res.json({
    tripId: trip.id,
    shuttleTripId: trip.shuttleTripId,
    lengthM: corridor.lengthM,
    vertexCount: corridor.coordinates.length,
    mildThresholdM: corridor.mildThresholdM,
    severeThresholdM: corridor.severeThresholdM,
    coordinates: corridor.coordinates.map(([lng, lat]) => ({ lat, lng })),
  });
}

safetyRouter.get(
  '/corridor/shuttle/:tripId',
  wrap(async (req, res) => {
    const trip = await loadAuthorisedTrip(req, res, true);
    if (trip) await corridorResponse(trip, res);
  })
);

safetyRouter.get(
  '/corridor/:tripId',
  wrap(async (req, res) => {
    const trip = await loadAuthorisedTrip(req, res);
    if (trip) await corridorResponse(trip, res);
  })
);

const PublishCorridorSchema = z
  .object({
    coordinates: z
      .array(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }))
      .min(2)
      .max(50000),
    mildThresholdM: z.number().int().min(50).max(5000).optional(),
    severeThresholdM: z.number().int().min(100).max(20000).optional(),
  })
  .refine((b) => !b.mildThresholdM || !b.severeThresholdM || b.severeThresholdM > b.mildThresholdM, {
    message: 'severeThresholdM must be greater than mildThresholdM',
  });

/**
 * PUT /safety/corridor/:tripId
 * Publishes the planned route polyline (e.g. the `path` returned by routing-engine POST /route)
 * as the trip's safety corridor. Allowed for the trip's company admin or its driver.
 */
safetyRouter.put(
  '/corridor/:tripId',
  wrap(async (req, res) => {
    const trip = await loadAuthorisedTrip(req, res);
    if (!trip) return;
    const user = currentUser(res);
    if (user.role !== 'admin' && trip.driverUserId !== user.id) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Only the trip driver or a company admin can publish a corridor' });
    }
    const parsed = PublishCorridorSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_CORRIDOR', message: parsed.error.issues[0].message });

    const corridor = await publishCorridor({ tripId: trip.id, ...parsed.data });
    resetTripStreams(trip.id); // detectors pick up the new geometry & thresholds
    return res.status(200).json({
      tripId: trip.id,
      vertexCount: corridor.coordinates.length,
      lengthM: corridor.lengthM,
      mildThresholdM: corridor.mildThresholdM,
      severeThresholdM: corridor.severeThresholdM,
    });
  })
);

// ---------------------------------------------------------------- Live location

/**
 * GET /safety/trips/:tripId/location
 * Latest fix per participant. Participants and company admins only.
 */
safetyRouter.get(
  '/trips/:tripId/location',
  wrap(async (req, res) => {
    const trip = await loadAuthorisedTrip(req, res);
    if (!trip) return;
    const result = await pool.query(
      `SELECT DISTINCT ON (tp.user_id) tp.user_id, u.full_name, ST_Y(tp.geom) AS lat, ST_X(tp.geom) AS lng,
              tp.speed_mps, tp.heading, tp.accuracy_m, tp.recorded_at
       FROM safety.tracking_points tp JOIN core.users u ON u.id = tp.user_id
       WHERE tp.trip_id = $1
       ORDER BY tp.user_id, tp.recorded_at DESC`,
      [trip.id]
    );
    res.json({
      tripId: trip.id,
      status: trip.status,
      positions: result.rows.map((r) => ({
        userId: Number(r.user_id),
        name: r.full_name,
        isDriver: Number(r.user_id) === trip.driverUserId,
        lat: Number(r.lat),
        lng: Number(r.lng),
        speedMps: r.speed_mps,
        heading: r.heading,
        accuracyM: r.accuracy_m,
        recordedAt: r.recorded_at,
      })),
    });
  })
);

/**
 * GET /safety/trips/:tripId/track
 * Full GPS history for a trip. Admin-only (location data protection).
 */
safetyRouter.get(
  '/trips/:tripId/track',
  requireRole('admin'),
  wrap(async (req, res) => {
    const trip = await loadAuthorisedTrip(req, res);
    if (!trip) return;
    const result = await pool.query(
      `SELECT user_id, ST_Y(geom) AS lat, ST_X(geom) AS lng, speed_mps, accuracy_m, recorded_at
       FROM safety.tracking_points WHERE trip_id = $1 ORDER BY recorded_at`,
      [trip.id]
    );
    res.json({
      tripId: trip.id,
      retentionDays: config.trackingRetentionDays,
      points: result.rows.map((r) => ({
        userId: Number(r.user_id), lat: Number(r.lat), lng: Number(r.lng),
        speedMps: r.speed_mps, accuracyM: r.accuracy_m, recordedAt: r.recorded_at,
      })),
    });
  })
);

// ---------------------------------------------------------------- Anomaly log

const AnomalyQuery = z.object({
  tripId: z.coerce.number().int().positive().optional(),
  level: z
    .enum(['warning', 'admin_alert', 'auto_sos', 'stall', 'trip_end', 'signal_lost', 'signal_restored', 'overdue'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** GET /safety/anomalies: company admin feed of detector events. */
safetyRouter.get(
  '/anomalies',
  requireRole('admin'),
  wrap(async (req, res) => {
    const parsed = AnomalyQuery.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_QUERY', message: parsed.error.issues[0].message });
    const { tripId, level, limit } = parsed.data;
    const result = await pool.query(
      `SELECT a.id, a.trip_id, a.user_id, u.full_name, a.level, a.distance_m, a.details, a.created_at,
              ST_Y(a.geom) AS lat, ST_X(a.geom) AS lng, t.kind, t.shuttle_trip_id
       FROM safety.anomaly_log a
       JOIN core.trips t ON t.id = a.trip_id
       LEFT JOIN core.users u ON u.id = a.user_id
       WHERE t.company_id = $1
         AND ($2::bigint IS NULL OR a.trip_id = $2)
         AND ($3::text IS NULL OR a.level = $3)
       ORDER BY a.created_at DESC
       LIMIT $4`,
      [currentUser(res).companyId, tripId ?? null, level ?? null, limit]
    );
    res.json({
      count: result.rows.length,
      anomalies: result.rows.map((r) => ({
        id: Number(r.id),
        tripId: Number(r.trip_id),
        tripKind: r.kind,
        shuttleTripId: r.shuttle_trip_id === null ? null : Number(r.shuttle_trip_id),
        userId: r.user_id === null ? null : Number(r.user_id),
        userName: r.full_name,
        level: r.level,
        distanceM: r.distance_m,
        lat: r.lat === null ? null : Number(r.lat),
        lng: r.lng === null ? null : Number(r.lng),
        details: r.details,
        createdAt: r.created_at,
      })),
    });
  })
);

// ---------------------------------------------------------------- Live fleet map

/**
 * GET /safety/admin/live-trips
 * Company admin fleet view: every active trip of the admin's company with a fix inside the
 * watchdog lookback window, positioned at the latest fix of its tracked stream (driver, or any
 * participant on a driverless trip). `stale` marks streams silent for SIGNAL_LOST_SEC or longer.
 */
safetyRouter.get(
  '/admin/live-trips',
  requireRole('admin'),
  wrap(async (_req, res) => {
    const result = await pool.query(
      `SELECT t.id, t.kind, t.status, t.shuttle_trip_id, du.full_name AS driver_name,
              sr.name AS route_name, v.plate_no, st.arrive_at,
              lf.user_id, u.full_name AS user_name, lf.lat, lf.lng, lf.speed_mps, lf.heading, lf.recorded_at,
              floor(extract(epoch FROM now() - lf.recorded_at))::int AS silent_sec,
              EXISTS (SELECT 1 FROM safety.route_boundaries rb WHERE rb.trip_id = t.id) AS has_corridor
       FROM core.trips t
       LEFT JOIN booking.shuttle_trips st ON st.id = t.shuttle_trip_id
       LEFT JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       LEFT JOIN booking.vehicles v ON v.id = st.vehicle_id
       LEFT JOIN core.users du ON du.id = t.driver_user_id
       CROSS JOIN LATERAL (
         SELECT tp.user_id, ST_Y(tp.geom) AS lat, ST_X(tp.geom) AS lng, tp.speed_mps, tp.heading, tp.recorded_at
         FROM safety.tracking_points tp
         WHERE tp.trip_id = t.id AND (t.driver_user_id IS NULL OR tp.user_id = t.driver_user_id)
         ORDER BY tp.recorded_at DESC
         LIMIT 1
       ) lf
       JOIN core.users u ON u.id = lf.user_id
       WHERE t.company_id = $1
         AND t.status NOT IN ('completed', 'cancelled')
         AND COALESCE(st.status, 'scheduled') NOT IN ('completed', 'cancelled')
         AND lf.recorded_at > now() - make_interval(mins => $2::int)
       ORDER BY lf.recorded_at DESC`,
      [currentUser(res).companyId, config.watchdogLookbackMin]
    );
    res.json({
      signalLostSec: config.signalLostSec,
      trips: result.rows.map((r) => ({
        tripId: Number(r.id),
        kind: r.kind,
        status: r.status,
        shuttleTripId: r.shuttle_trip_id === null ? null : Number(r.shuttle_trip_id),
        routeName: r.route_name,
        plateNo: r.plate_no,
        driverName: r.driver_name,
        plannedArrival: r.arrive_at,
        hasCorridor: r.has_corridor,
        position: {
          userId: Number(r.user_id),
          name: r.user_name,
          lat: Number(r.lat),
          lng: Number(r.lng),
          speedMps: r.speed_mps,
          heading: r.heading,
          recordedAt: r.recorded_at,
        },
        silentSec: Math.max(0, r.silent_sec),
        stale: r.silent_sec >= config.signalLostSec,
      })),
    });
  })
);

// ---------------------------------------------------------------- Safety preferences

const PreferencesSchema = z.object({
  womenOnly: z.boolean(),
  emergencyContactName: z.string().trim().max(120).nullable().optional(),
  emergencyContactPhone: z
    .string()
    .trim()
    .regex(/^\+?[0-9 ()-]{7,20}$/, 'Invalid phone number')
    .nullable()
    .optional(),
  emergencyContactEmail: z.string().trim().toLowerCase().email().nullable().optional(),
  /** Opt-in: email the contact when a trip starts and completes. Omitted = keep the stored value. */
  shareTripsWithContact: z.boolean().optional(),
});

function mapPrefs(row: any | undefined) {
  return {
    womenOnly: row?.women_only ?? false,
    emergencyContactName: row?.emergency_contact_name ?? null,
    emergencyContactPhone: row?.emergency_contact_phone ?? null,
    emergencyContactEmail: row?.emergency_contact_email ?? null,
    shareTripsWithContact: row?.share_trips_with_contact ?? false,
    updatedAt: row?.updated_at ?? null,
  };
}

safetyRouter.get(
  '/preferences',
  wrap(async (_req, res) => {
    const user = currentUser(res);
    const result = await pool.query(
      `SELECT p.*, u.corporate_verified, u.gender FROM core.users u
       LEFT JOIN safety.safety_preferences p ON p.user_id = u.id WHERE u.id = $1`,
      [user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'USER_NOT_FOUND', message: 'No profile for this account' });
    const row = result.rows[0];
    res.json({
      ...mapPrefs(row.user_id ? row : undefined),
      corporateVerified: row.corporate_verified,
      womenOnlyEligible: row.gender === 'female',
    });
  })
);

/**
 * PUT /safety/preferences
 * Women-only matching can only be enabled by users whose profile gender is female, so the
 * flag can be trusted by Module 1's matching filter.
 */
safetyRouter.put(
  '/preferences',
  wrap(async (req, res) => {
    const user = currentUser(res);
    const parsed = PreferencesSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_PREFERENCES', message: parsed.error.issues[0].message });
    const p = parsed.data;

    if (p.womenOnly) {
      const g = await pool.query(`SELECT gender FROM core.users WHERE id = $1`, [user.id]);
      if (g.rows[0]?.gender !== 'female') {
        return res.status(403).json({ error: 'NOT_ELIGIBLE', message: 'Women-only matching is available to female employees only' });
      }
    }

    if (p.shareTripsWithContact && !p.emergencyContactEmail) {
      return res.status(400).json({
        error: 'CONTACT_EMAIL_REQUIRED',
        message: 'Add an emergency contact email to share your trips with them',
      });
    }

    const result = await pool.query(
      `INSERT INTO safety.safety_preferences
         (user_id, women_only, emergency_contact_name, emergency_contact_phone, emergency_contact_email,
          share_trips_with_contact, updated_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, false), now())
       ON CONFLICT (user_id) DO UPDATE SET
         women_only = EXCLUDED.women_only,
         emergency_contact_name = EXCLUDED.emergency_contact_name,
         emergency_contact_phone = EXCLUDED.emergency_contact_phone,
         emergency_contact_email = EXCLUDED.emergency_contact_email,
         share_trips_with_contact = COALESCE($6, safety.safety_preferences.share_trips_with_contact),
         updated_at = now()
       RETURNING *`,
      [
        user.id,
        p.womenOnly,
        p.emergencyContactName || null,
        p.emergencyContactPhone || null,
        p.emergencyContactEmail || null,
        p.shareTripsWithContact ?? null,
      ]
    );
    res.json(mapPrefs(result.rows[0]));
  })
);
