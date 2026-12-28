import { Router, Request, Response } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { pool } from '../db/pool';
import {
  requireAuth,
  requireRole,
  requireVerified,
  extractBearerToken,
  JWT_SECRET,
  JwtUserPayload,
} from '../middleware/auth';
import {
  allocateSeats,
  expireStaleHolds,
  SeatAllocationError,
} from '../services/seatAllocation';

export const bookingRouter = Router();

const HOLD_DURATION_MINUTES = parseInt(process.env.HOLD_DURATION_MINUTES || '5', 10);
const PASS_STEP_SECONDS = 30;

function getPassSecret(): string {
  const secret = process.env.PASS_TOKEN_SECRET;
  if (secret && secret.trim().length > 0) {
    return secret;
  }
  return JWT_SECRET;
}

export function computeBookingPassCode(
  bookingId: number,
  userId: number,
  tripId: number,
  step: number = Math.floor(Date.now() / 1000 / PASS_STEP_SECONDS)
): string {
  const mac = crypto
    .createHmac('sha256', getPassSecret())
    .update(`${bookingId}:${userId}:${tripId}:${step}`)
    .digest();
  const codeInt = (mac.readUInt32BE(0) % 900000) + 100000;
  return codeInt.toString();
}

export function verifyBookingPassCode(
  bookingId: number,
  userId: number,
  tripId: number,
  candidate: string,
  nowMs: number = Date.now()
): boolean {
  const trimmed = candidate.trim();
  if (!/^\d{6}$/.test(trimmed)) return false;
  const currentStep = Math.floor(nowMs / 1000 / PASS_STEP_SECONDS);
  const candidateBuf = Buffer.from(trimmed, 'utf8');
  for (const offset of [-1, 0, 1]) {
    const expected = computeBookingPassCode(bookingId, userId, tripId, currentStep + offset);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

async function authorizeDriverOrAdminForTrip(
  tripId: number,
  user: JwtUserPayload,
  res: Response
): Promise<{ id: number; status: string; driver_id: number | null; driver_user_id: number | null; company_id: number | null } | null> {
  const tripRes = await pool.query(
    `SELECT st.id, st.status, st.driver_id, d.user_id AS driver_user_id, sr.company_id
     FROM booking.shuttle_trips st
     JOIN booking.shuttle_routes sr ON sr.id = st.route_id
     LEFT JOIN booking.drivers d ON d.id = st.driver_id
     WHERE st.id = $1`,
    [tripId]
  );

  if (tripRes.rows.length === 0) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Shuttle trip not found', details: {} } });
    return null;
  }

  const trip = tripRes.rows[0];
  if (user.role === 'admin') {
    if (user.companyId && trip.company_id && Number(trip.company_id) !== Number(user.companyId)) {
      res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'Trip belongs to another corporate tenant', details: {} },
      });
      return null;
    }
  } else if (user.role === 'driver') {
    if (!trip.driver_user_id || Number(trip.driver_user_id) !== Number(user.userId)) {
      res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'You are not the assigned driver for this trip', details: {} },
      });
      return null;
    }
  }

  return trip;
}

const bookingSchema = z.object({
  partySize: z.number().int().min(1, 'Party size must be at least 1').max(6, 'Party size cannot exceed 6'),
  seatIds: z.array(z.number().int().positive()).optional(),
  requireAccessible: z.boolean().optional(),
});

const waitlistSchema = z.object({
  partySize: z.number().int().min(1, 'Party size must be at least 1').max(6, 'Party size cannot exceed 6').default(1),
});

const holdSchema = z.object({
  partySize: z.number().int().min(1, 'Party size must be at least 1').max(6, 'Party size cannot exceed 6'),
  seatIds: z.array(z.number().int().positive()).optional(),
  requireAccessible: z.boolean().optional(),
});

const vehicleSchema = z.object({
  plateNo: z.string().min(3),
  type: z.string().min(2),
  capacity: z.number().int().positive('Capacity must be greater than 0'),
  seatLayoutJson: z.record(z.any()).optional().default({}),
  companyId: z.number().int().positive().optional(),
});

const updateVehicleSchema = z.object({
  plateNo: z.string().min(3).optional(),
  type: z.string().min(2).optional(),
  capacity: z.number().int().positive().optional(),
  active: z.boolean().optional(),
  seatLayoutJson: z.record(z.any()).optional(),
});

const createTripSchema = z.object({
  routeId: z.number().int().positive(),
  vehicleId: z.number().int().positive(),
  driverId: z.number().int().positive().optional(),
  departAt: z.string().datetime(),
  arriveAt: z.string().datetime(),
  bookingCutoffAt: z.string().datetime(),
});

const updateTripSchema = z.object({
  driverId: z.number().int().positive().nullable().optional(),
  vehicleId: z.number().int().positive().optional(),
  departAt: z.string().datetime().optional(),
  arriveAt: z.string().datetime().optional(),
  status: z.enum(['scheduled', 'boarding', 'in_progress', 'completed', 'cancelled']).optional(),
  bookingCutoffAt: z.string().datetime().optional(),
});

// ============================================================================
// 1. TRIP SEARCH & DETAIL
// ============================================================================

// GET /trips - Trip search with server-side availableSeats computation (including holds)
bookingRouter.get('/trips', async (req: Request, res: Response) => {
  try {
    const { origin, destination, date, seatsNeeded, driverId } = req.query;

    let minSeats = 1;
    if (seatsNeeded !== undefined) {
      const parsed = Number(seatsNeeded);
      if (!Number.isInteger(parsed) || parsed < 1) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'seatsNeeded must be a positive integer',
            details: {},
          },
        });
        return;
      }
      minSeats = parsed;
    }

    let filterDriverUserId: number | null = null;
    let filterDriverId: number | null = null;
    if (driverId !== undefined) {
      if (driverId === 'me') {
        const token = extractBearerToken(req);
        if (!token) {
          res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required for driverId=me', details: {} } });
          return;
        }
        try {
          const decoded = jwt.verify(token, JWT_SECRET) as JwtUserPayload;
          filterDriverUserId = decoded.userId;
        } catch {
          res.status(401).json({ error: { code: 'INVALID_TOKEN', message: 'Invalid token', details: {} } });
          return;
        }
      } else {
        const parsedDriver = parseInt(driverId as string, 10);
        if (isNaN(parsedDriver) || parsedDriver < 1) {
          res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'driverId must be "me" or a positive integer', details: {} } });
          return;
        }
        filterDriverId = parsedDriver;
      }
    }

    // Clean up stale holds before reading availability
    await expireStaleHolds(pool as any);

    // Keep recurring corporate shuttle departures active in non-test environments if all seeded schedules rolled past now()
    if (process.env.NODE_ENV !== 'test') {
      try {
        const activeCountRes = await pool.query(
          `SELECT COUNT(*)::int AS cnt
           FROM booking.shuttle_trips
           WHERE status IN ('scheduled', 'boarding', 'in_progress')
             AND (status != 'scheduled' OR booking_cutoff_at > now())`
        );
        if (Number(activeCountRes.rows[0]?.cnt || 0) === 0) {
          await pool.query(
            `UPDATE booking.shuttle_trips
             SET depart_at = now() + ((id * 2) || ' hours')::interval,
                 arrive_at = now() + ((id * 2 + 1) || ' hours')::interval + interval '15 minutes',
                 booking_cutoff_at = now() + ((id * 2) || ' hours')::interval - interval '30 minutes',
                 status = 'scheduled'
             WHERE id BETWEEN 1 AND 10`
          );
        }
      } catch {
        // Non-fatal rollover guard
      }
    }

    const statusFilter =
      filterDriverUserId !== null || filterDriverId !== null
        ? `st.status IN ('scheduled', 'boarding', 'in_progress')`
        : `(st.status IN ('boarding', 'in_progress') OR (st.status = 'scheduled' AND st.booking_cutoff_at > now()))`;

    let query = `
      SELECT
        st.id,
        st.route_id,
        sr.name AS route_name,
        sr.origin_name,
        sr.destination_name,
        sr.stops_json,
        st.vehicle_id,
        v.plate_no,
        v.type AS vehicle_type,
        v.capacity AS total_capacity,
        st.driver_id,
        u.full_name AS driver_name,
        st.depart_at,
        st.arrive_at,
        st.status,
        st.booking_cutoff_at,
        (v.capacity - COALESCE(booked.count, 0)) AS available_seats
      FROM booking.shuttle_trips st
      JOIN booking.shuttle_routes sr ON sr.id = st.route_id
      JOIN booking.vehicles v ON v.id = st.vehicle_id
      LEFT JOIN booking.drivers d ON d.id = st.driver_id
      LEFT JOIN core.users u ON u.id = d.user_id
      LEFT JOIN (
        SELECT trip_id, COUNT(*) AS count
        FROM (
          SELECT trip_id, seat_id FROM booking.seat_assignments WHERE status = 'active'
          UNION
          SELECT trip_id, seat_id FROM booking.seat_holds WHERE status = 'held' AND expires_at > now()
        ) occupied
        GROUP BY trip_id
      ) booked ON booked.trip_id = st.id
      WHERE ${statusFilter}
    `;

    const params: any[] = [];
    let paramIndex = 1;

    if (filterDriverUserId !== null) {
      query += ` AND d.user_id = $${paramIndex++}`;
      params.push(filterDriverUserId);
    }

    if (filterDriverId !== null) {
      query += ` AND st.driver_id = $${paramIndex++}`;
      params.push(filterDriverId);
    }

    if (origin) {
      query += ` AND (
        sr.origin_name ILIKE $${paramIndex}
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(sr.stops_json) = 'array' AND jsonb_array_length(sr.stops_json) > 1
              THEN sr.stops_json - (jsonb_array_length(sr.stops_json) - 1)
              ELSE '[]'::jsonb
            END
          ) elem
          WHERE COALESCE(elem->>'name', elem->>'stopName', '') ILIKE $${paramIndex}
        )
      )`;
      paramIndex++;
      params.push(`%${origin}%`);
    }

    if (destination) {
      query += ` AND (
        sr.destination_name ILIKE $${paramIndex}
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(sr.stops_json) = 'array' AND jsonb_array_length(sr.stops_json) > 1
              THEN sr.stops_json - 0
              ELSE '[]'::jsonb
            END
          ) elem
          WHERE COALESCE(elem->>'name', elem->>'stopName', '') ILIKE $${paramIndex}
        )
      )`;
      paramIndex++;
      params.push(`%${destination}%`);
    }

    if (date) {
      query += ` AND DATE(st.depart_at) = $${paramIndex++}`;
      params.push(date);
    }

    query += ` ORDER BY st.depart_at ASC`;

    const result = await pool.query(query, params);

    const filtered = result.rows.filter((row) => row.available_seats >= minSeats);

    res.status(200).json({
      trips: filtered.map((t) => ({
        id: t.id,
        routeId: t.route_id,
        routeName: t.route_name,
        originName: t.origin_name,
        destinationName: t.destination_name,
        stops: t.stops_json,
        vehicle: {
          id: t.vehicle_id,
          plateNo: t.plate_no,
          type: t.vehicle_type,
          capacity: t.total_capacity,
        },
        driver: {
          id: t.driver_id,
          name: t.driver_name,
        },
        departAt: t.depart_at,
        arriveAt: t.arrive_at,
        status: t.status,
        bookingCutoffAt: t.booking_cutoff_at,
        availableSeats: Math.max(0, parseInt(t.available_seats, 10)),
      })),
    });
  } catch (err: any) {
    console.error('Error searching trips:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to search shuttle trips',
        details: { error: err.message },
      },
    });
  }
});

// GET /trips/:id - Detail with seat map and seat availability (including holds)
bookingRouter.get('/trips/:id', async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  try {
    await expireStaleHolds(pool as any, tripId);

    const tripRes = await pool.query(
      `SELECT st.*, sr.name AS route_name, sr.origin_name, sr.destination_name, sr.stops_json,
              v.plate_no, v.type AS vehicle_type, v.capacity, v.seat_layout_json,
              u.full_name AS driver_name
       FROM booking.shuttle_trips st
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       JOIN booking.vehicles v ON v.id = st.vehicle_id
       LEFT JOIN booking.drivers d ON d.id = st.driver_id
       LEFT JOIN core.users u ON u.id = d.user_id
       WHERE st.id = $1`,
      [tripId]
    );

    if (tripRes.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Shuttle trip not found', details: {} } });
      return;
    }

    const trip = tripRes.rows[0];

    const seatsRes = await pool.query(
      `SELECT s.id, s.seat_label, s.row_no, s.col_no, s.is_window, s.is_aisle, s.is_accessible,
              CASE
                WHEN sa.id IS NOT NULL THEN false
                WHEN sh.id IS NOT NULL THEN false
                ELSE true
              END AS is_available
       FROM booking.seats s
       LEFT JOIN booking.seat_assignments sa ON sa.seat_id = s.id AND sa.trip_id = $1 AND sa.status = 'active'
       LEFT JOIN booking.seat_holds sh ON sh.seat_id = s.id AND sh.trip_id = $1 AND sh.status = 'held' AND sh.expires_at > now()
       WHERE s.vehicle_id = $2
       ORDER BY s.row_no ASC, s.col_no ASC`,
      [tripId, trip.vehicle_id]
    );

    const availableCount = seatsRes.rows.filter((s) => s.is_available).length;

    res.status(200).json({
      trip: {
        id: trip.id,
        routeId: trip.route_id,
        routeName: trip.route_name,
        originName: trip.origin_name,
        destinationName: trip.destination_name,
        stops: trip.stops_json,
        departAt: trip.depart_at,
        arriveAt: trip.arrive_at,
        status: trip.status,
        bookingCutoffAt: trip.booking_cutoff_at,
        vehicle: {
          id: trip.vehicle_id,
          plateNo: trip.plate_no,
          type: trip.vehicle_type,
          capacity: trip.capacity,
          layout: trip.seat_layout_json,
        },
        driverName: trip.driver_name,
        availableSeats: availableCount,
        seats: seatsRes.rows.map((s) => ({
          id: s.id,
          label: s.seat_label,
          row: s.row_no,
          col: s.col_no,
          isWindow: s.is_window,
          isAisle: s.is_aisle,
          isAccessible: s.is_accessible,
          isAvailable: s.is_available,
        })),
      },
    });
  } catch (err: any) {
    console.error('Error fetching trip details:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch trip details', details: { error: err.message } },
    });
  }
});

// GET /trips/:id/manifest - Passenger manifest restricted to assigned driver or corporate admin
bookingRouter.get('/trips/:id/manifest', requireAuth, requireRole('driver', 'admin'), async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  try {
    const trip = await authorizeDriverOrAdminForTrip(tripId, req.user!, res);
    if (!trip) return;

    const manifestRes = await pool.query(
      `SELECT
        b.id AS booking_id,
        b.user_id,
        u.full_name AS passenger_name,
        u.email AS passenger_email,
        u.phone AS passenger_phone,
        c.name AS company_name,
        b.party_size,
        b.status AS booking_status,
        b.created_at AS booked_at,
        b.boarded_at,
        COALESCE(
          json_agg(
            json_build_object(
              'seatId', s.id,
              'seatLabel', s.seat_label,
              'row', s.row_no,
              'col', s.col_no
            )
          ) FILTER (WHERE s.id IS NOT NULL),
          '[]'::json
        ) AS assigned_seats
      FROM booking.bookings b
      JOIN core.users u ON u.id = b.user_id
      LEFT JOIN core.companies c ON c.id = u.company_id
      LEFT JOIN booking.seat_assignments sa ON sa.booking_id = b.id AND sa.status = 'active'
      LEFT JOIN booking.seats s ON s.id = sa.seat_id
      WHERE b.trip_id = $1 AND b.status IN ('confirmed', 'boarded', 'completed')
      GROUP BY b.id, b.user_id, u.full_name, u.email, u.phone, c.name, b.party_size, b.status, b.created_at, b.boarded_at
      ORDER BY b.created_at ASC`,
      [tripId]
    );

    const manifest = manifestRes.rows.map((row) => ({
      id: `#DX-${row.booking_id.toString().padStart(4, '0')}`,
      bookingId: row.booking_id,
      userId: row.user_id,
      name: row.passenger_name,
      email: row.passenger_email,
      phone: row.passenger_phone,
      org: row.company_name || null,
      partySize: row.party_size,
      status: row.booking_status === 'boarded' || row.booking_status === 'completed' ? 'Boarded' : 'Waiting',
      bookedAt: row.booked_at,
      boardedAt: row.boarded_at,
      seat: row.assigned_seats.length > 0 ? `Seat ${row.assigned_seats[0].seatLabel}` : 'Seat Unassigned',
      assignedSeats: row.assigned_seats,
    }));

    res.status(200).json({ tripId, manifest });
  } catch (err: any) {
    console.error('Error in GET /trips/:id/manifest:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to fetch trip manifest',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  }
});

// POST /trips/:id/board - Boarding check-in via verified HMAC-TOTP passCode or driver manual check-in
bookingRouter.post('/trips/:id/board', requireAuth, requireRole('driver', 'admin'), async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const { bookingId, passCode } = req.body || {};
  if (!bookingId && !passCode) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'bookingId or passCode is required', details: {} } });
    return;
  }

  try {
    const trip = await authorizeDriverOrAdminForTrip(tripId, req.user!, res);
    if (!trip) return;

    if (!['scheduled', 'boarding', 'in_progress'].includes(trip.status)) {
      res.status(409).json({
        error: { code: 'INVALID_TRIP_STATUS', message: `Cannot board passengers when trip is ${trip.status}`, details: {} },
      });
      return;
    }

    let matchedBooking: { id: number; user_id: number; status: string } | null = null;

    if (bookingId !== undefined && bookingId !== null) {
      const parsedBookingId = parseInt(String(bookingId), 10);
      if (isNaN(parsedBookingId)) {
        res.status(400).json({ error: { code: 'INVALID_ID', message: 'bookingId must be an integer', details: {} } });
        return;
      }
      const bRes = await pool.query(
        `SELECT id, user_id, status FROM booking.bookings WHERE id = $1 AND trip_id = $2`,
        [parsedBookingId, tripId]
      );
      if (bRes.rows.length === 0) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found for this trip', details: {} } });
        return;
      }
      matchedBooking = bRes.rows[0];
      if (passCode && !verifyBookingPassCode(matchedBooking!.id, matchedBooking!.user_id, tripId, String(passCode))) {
        res.status(403).json({
          error: { code: 'INVALID_PASS_CODE', message: 'Pass code is invalid or expired', details: {} },
        });
        return;
      }
    } else if (passCode) {
      const candidatesRes = await pool.query(
        `SELECT id, user_id, status FROM booking.bookings WHERE trip_id = $1 AND status IN ('confirmed', 'boarded')`,
        [tripId]
      );
      for (const row of candidatesRes.rows) {
        if (verifyBookingPassCode(row.id, row.user_id, tripId, String(passCode))) {
          matchedBooking = row;
          break;
        }
      }
      if (!matchedBooking) {
        res.status(404).json({
          error: { code: 'INVALID_PASS_CODE', message: 'No active booking matched this rotating pass code', details: {} },
        });
        return;
      }
    }

    if (!matchedBooking) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found for this trip', details: {} } });
      return;
    }

    if (matchedBooking.status === 'boarded' || matchedBooking.status === 'completed') {
      res.status(409).json({ error: { code: 'ALREADY_BOARDED', message: 'Passenger has already boarded this trip', details: {} } });
      return;
    }

    if (matchedBooking.status !== 'confirmed') {
      res.status(400).json({
        error: { code: 'INVALID_BOOKING_STATUS', message: `Booking status '${matchedBooking.status}' is not eligible for boarding`, details: {} },
      });
      return;
    }

    const updateRes = await pool.query(
      `UPDATE booking.bookings
       SET status = 'boarded', boarded_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND trip_id = $2 AND status = 'confirmed'
       RETURNING id, trip_id, user_id, status, boarded_at`,
      [matchedBooking.id, tripId]
    );

    if (updateRes.rows.length === 0) {
      res.status(409).json({ error: { code: 'ALREADY_BOARDED', message: 'Booking could not be transitioned to boarded', details: {} } });
      return;
    }

    const passengerRes = await pool.query(
      `SELECT u.full_name, u.email, c.name AS company_name FROM core.users u
       LEFT JOIN core.companies c ON c.id = u.company_id
       WHERE u.id = $1`,
      [updateRes.rows[0].user_id]
    );

    const passenger = passengerRes.rows[0] || {};

    res.status(200).json({
      success: true,
      bookingId: matchedBooking.id,
      passengerName: passenger.full_name,
      passengerEmail: passenger.email,
      company: passenger.company_name || null,
      status: 'Boarded',
      boardedAt: updateRes.rows[0].boarded_at,
    });
  } catch (err: any) {
    console.error('Error in POST /trips/:id/board:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to board passenger',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  }
});

const driverStatusSchema = z.object({
  status: z.enum(['boarding', 'in_progress', 'completed']),
});

const ALLOWED_DRIVER_STATUS_TRANSITIONS: Record<string, string[]> = {
  scheduled: ['boarding', 'in_progress'],
  boarding: ['in_progress'],
  in_progress: ['completed'],
};

// PATCH /trips/:id/status - Driver/admin lifecycle transition (scheduled -> boarding -> in_progress -> completed)
bookingRouter.patch('/trips/:id/status', requireAuth, requireRole('driver', 'admin'), async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const parsed = driverStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid trip status transition payload',
        details: parsed.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const nextStatus = parsed.data.status;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const tripRes = await client.query(
      `SELECT st.id, st.status, st.driver_id, d.user_id AS driver_user_id, sr.company_id
       FROM booking.shuttle_trips st
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       LEFT JOIN booking.drivers d ON d.id = st.driver_id
       WHERE st.id = $1
       FOR UPDATE OF st`,
      [tripId]
    );

    if (tripRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Shuttle trip not found', details: {} } });
      return;
    }

    const trip = tripRes.rows[0];
    if (req.user!.role === 'driver' && Number(trip.driver_user_id) !== Number(req.user!.userId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You are not the assigned driver for this trip', details: {} } });
      return;
    }
    if (req.user!.role === 'admin' && req.user!.companyId && trip.company_id && Number(trip.company_id) !== Number(req.user!.companyId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Trip belongs to another corporate tenant', details: {} } });
      return;
    }

    const allowedNext = ALLOWED_DRIVER_STATUS_TRANSITIONS[trip.status] || [];
    if (!allowedNext.includes(nextStatus)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'INVALID_STATUS_TRANSITION',
          message: `Cannot transition trip from '${trip.status}' to '${nextStatus}'`,
          details: { currentStatus: trip.status, allowedNext },
        },
      });
      return;
    }

    const updated = await client.query(
      `UPDATE booking.shuttle_trips
       SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, status, updated_at`,
      [nextStatus, tripId]
    );

    if (nextStatus === 'completed') {
      await client.query(
        `UPDATE booking.bookings
         SET status = 'completed', updated_at = NOW()
         WHERE trip_id = $1 AND status = 'boarded'`,
        [tripId]
      );
    }

    // Keep core.trips status synchronized with shuttle trip lifecycle (Contract C4)
    await client
      .query(
        `INSERT INTO core.trips (id, kind, company_id, driver_user_id, status, planned_start, started_at, ended_at)
         VALUES (
           $1, 'shuttle', $2, $3, $4::text, now(),
           CASE WHEN $4::text = 'in_progress' THEN now() ELSE NULL END,
           CASE WHEN $4::text = 'completed' THEN now() ELSE NULL END
         )
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           driver_user_id = COALESCE(EXCLUDED.driver_user_id, core.trips.driver_user_id),
           started_at = CASE WHEN EXCLUDED.status = 'in_progress' AND core.trips.started_at IS NULL THEN now() ELSE core.trips.started_at END,
           ended_at = CASE WHEN EXCLUDED.status = 'completed' THEN now() ELSE core.trips.ended_at END`,
        [tripId, trip.company_id || 1, trip.driver_user_id || null, nextStatus]
      )
      .catch(() => {});

    await client.query('COMMIT');
    res.status(200).json({ trip: updated.rows[0] });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error in PATCH /trips/:id/status:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to update trip status',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  } finally {
    client.release();
  }
});

// ============================================================================
// 2. ADMIN TRIP & VEHICLE MANAGEMENT
// ============================================================================

// POST /trips - Admin schedules a new trip
bookingRouter.post('/trips', requireAuth, requireRole('admin'), async (req: Request, res: Response) => {
  const parseResult = createTripSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid trip scheduling payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { routeId, vehicleId, driverId, departAt, arriveAt, bookingCutoffAt } = parseResult.data;

  const dDepart = new Date(departAt);
  const dArrive = new Date(arriveAt);
  const dCutoff = new Date(bookingCutoffAt);

  if (dCutoff >= dDepart) {
    res.status(400).json({
      error: {
        code: 'INVALID_CUTOFF',
        message: 'bookingCutoffAt must be strictly before departAt',
        details: {},
      },
    });
    return;
  }

  if (dDepart >= dArrive) {
    res.status(400).json({
      error: {
        code: 'INVALID_TIMING',
        message: 'departAt must be strictly before arriveAt',
        details: {},
      },
    });
    return;
  }

  try {
    const companyId = req.user?.companyId;

    const routeRes = await pool.query(
      'SELECT id, company_id FROM booking.shuttle_routes WHERE id = $1',
      [routeId]
    );
    if (routeRes.rows.length === 0) {
      res.status(404).json({ error: { code: 'ROUTE_NOT_FOUND', message: 'Shuttle route not found', details: {} } });
      return;
    }
    if (companyId && routeRes.rows[0].company_id && Number(routeRes.rows[0].company_id) !== Number(companyId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Route belongs to another corporate tenant', details: {} } });
      return;
    }

    const vehicleRes = await pool.query(
      'SELECT id, company_id, active FROM booking.vehicles WHERE id = $1',
      [vehicleId]
    );
    if (vehicleRes.rows.length === 0) {
      res.status(404).json({ error: { code: 'VEHICLE_NOT_FOUND', message: 'Vehicle not found', details: {} } });
      return;
    }
    if (companyId && vehicleRes.rows[0].company_id && Number(vehicleRes.rows[0].company_id) !== Number(companyId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Vehicle belongs to another corporate tenant', details: {} } });
      return;
    }
    if (!vehicleRes.rows[0].active) {
      res.status(400).json({ error: { code: 'VEHICLE_INACTIVE', message: 'Vehicle is currently inactive', details: {} } });
      return;
    }

    if (driverId) {
      const driverRes = await pool.query(
        'SELECT id, company_id, active FROM booking.drivers WHERE id = $1',
        [driverId]
      );
      if (driverRes.rows.length === 0 || !driverRes.rows[0].active) {
        res.status(400).json({ error: { code: 'INVALID_DRIVER', message: 'Driver not found or inactive', details: {} } });
        return;
      }
      if (companyId && driverRes.rows[0].company_id && Number(driverRes.rows[0].company_id) !== Number(companyId)) {
        res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Driver belongs to another corporate tenant', details: {} } });
        return;
      }
    }

    const result = await pool.query(
      `INSERT INTO booking.shuttle_trips (route_id, vehicle_id, driver_id, depart_at, arrive_at, booking_cutoff_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'scheduled')
       RETURNING *`,
      [routeId, vehicleId, driverId || null, departAt, arriveAt, bookingCutoffAt]
    );

    res.status(201).json({ trip: result.rows[0] });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to schedule trip',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  }
});

const ADMIN_TRIP_TRANSITIONS: Record<string, string[]> = {
  scheduled: ['boarding', 'in_progress', 'cancelled'],
  boarding: ['scheduled', 'in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

// PATCH /trips/:id - Admin updates an existing trip
bookingRouter.patch('/trips/:id', requireAuth, requireRole('admin'), async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const parseResult = updateTripSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid trip update payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { driverId, vehicleId, departAt, arriveAt, status, bookingCutoffAt } = parseResult.data;

  try {
    const tripCheck = await pool.query(
      `SELECT st.*, sr.company_id AS route_company_id
       FROM booking.shuttle_trips st
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       WHERE st.id = $1`,
      [tripId]
    );
    if (tripCheck.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trip not found', details: {} } });
      return;
    }

    const existingTrip = tripCheck.rows[0];
    const companyId = req.user?.companyId;
    if (companyId && existingTrip.route_company_id && Number(existingTrip.route_company_id) !== Number(companyId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Trip belongs to another corporate tenant', details: {} } });
      return;
    }

    if (status && status !== existingTrip.status) {
      const allowedNext = ADMIN_TRIP_TRANSITIONS[existingTrip.status] || [];
      if (!allowedNext.includes(status)) {
        res.status(409).json({
          error: {
            code: 'INVALID_STATUS_TRANSITION',
            message: `Cannot transition trip from '${existingTrip.status}' to '${status}'`,
            details: { currentStatus: existingTrip.status, allowedNext },
          },
        });
        return;
      }
    }

    const effectiveDepart = new Date(departAt ?? existingTrip.depart_at);
    const effectiveArrive = new Date(arriveAt ?? existingTrip.arrive_at);
    const effectiveCutoff = new Date(bookingCutoffAt ?? existingTrip.booking_cutoff_at);
    if (effectiveCutoff >= effectiveDepart) {
      res.status(400).json({
        error: { code: 'INVALID_CUTOFF', message: 'bookingCutoffAt must be strictly before departAt', details: {} },
      });
      return;
    }
    if (effectiveDepart >= effectiveArrive) {
      res.status(400).json({
        error: { code: 'INVALID_TIMING', message: 'departAt must be strictly before arriveAt', details: {} },
      });
      return;
    }

    if (vehicleId !== undefined && vehicleId !== existingTrip.vehicle_id) {
      const activeSeatsRes = await pool.query(
        `SELECT COUNT(*) AS count FROM booking.seat_assignments WHERE trip_id = $1 AND status = 'active'`,
        [tripId]
      );
      if (parseInt(activeSeatsRes.rows[0].count, 10) > 0) {
        res.status(409).json({
          error: {
            code: 'VEHICLE_SWAP_BLOCKED',
            message: 'Cannot change vehicle while active seat assignments exist on this trip',
            details: {},
          },
        });
        return;
      }
      const vehCheck = await pool.query(
        'SELECT id, company_id, active FROM booking.vehicles WHERE id = $1',
        [vehicleId]
      );
      if (vehCheck.rows.length === 0 || !vehCheck.rows[0].active) {
        res.status(400).json({ error: { code: 'INVALID_VEHICLE', message: 'Vehicle not found or inactive', details: {} } });
        return;
      }
      if (companyId && vehCheck.rows[0].company_id && Number(vehCheck.rows[0].company_id) !== Number(companyId)) {
        res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Vehicle belongs to another corporate tenant', details: {} } });
        return;
      }
    }

    if (driverId !== undefined && driverId !== null) {
      const drvCheck = await pool.query(
        'SELECT id, company_id, active FROM booking.drivers WHERE id = $1',
        [driverId]
      );
      if (drvCheck.rows.length === 0 || !drvCheck.rows[0].active) {
        res.status(400).json({ error: { code: 'INVALID_DRIVER', message: 'Driver not found or inactive', details: {} } });
        return;
      }
      if (companyId && drvCheck.rows[0].company_id && Number(drvCheck.rows[0].company_id) !== Number(companyId)) {
        res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Driver belongs to another corporate tenant', details: {} } });
        return;
      }
    }

    const updates: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (driverId !== undefined) {
      updates.push(`driver_id = $${idx++}`);
      values.push(driverId);
    }
    if (vehicleId !== undefined) {
      updates.push(`vehicle_id = $${idx++}`);
      values.push(vehicleId);
    }
    if (departAt !== undefined) {
      updates.push(`depart_at = $${idx++}`);
      values.push(departAt);
    }
    if (arriveAt !== undefined) {
      updates.push(`arrive_at = $${idx++}`);
      values.push(arriveAt);
    }
    if (status !== undefined) {
      updates.push(`status = $${idx++}`);
      values.push(status);
    }
    if (bookingCutoffAt !== undefined) {
      updates.push(`booking_cutoff_at = $${idx++}`);
      values.push(bookingCutoffAt);
    }

    if (updates.length === 0) {
      res.status(400).json({ error: { code: 'NO_UPDATES', message: 'No fields provided to update', details: {} } });
      return;
    }

    updates.push(`version = version + 1`);
    values.push(tripId);

    const query = `UPDATE booking.shuttle_trips SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`;
    const result = await pool.query(query, values);

    res.status(200).json({ trip: result.rows[0] });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to update trip', details: { error: err.message } },
    });
  }
});

// GET /vehicles - List vehicles
bookingRouter.get('/vehicles', async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT id, company_id, plate_no, type, capacity, seat_layout_json, active, created_at
       FROM booking.vehicles
       ORDER BY id ASC`
    );
    res.status(200).json({ vehicles: result.rows });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch vehicles', details: { error: err.message } },
    });
  }
});

// POST /vehicles - Admin creates a vehicle and auto-generates seat rows
bookingRouter.post('/vehicles', requireAuth, requireRole('admin'), async (req: Request, res: Response) => {
  const parseResult = vehicleSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid vehicle payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { plateNo, type, capacity, seatLayoutJson, companyId } = parseResult.data;
  const callerCompanyId = req.user?.companyId ?? null;
  if (callerCompanyId && companyId && Number(companyId) !== Number(callerCompanyId)) {
    res.status(403).json({
      error: { code: 'FORBIDDEN', message: 'Cannot create vehicle for another corporate tenant', details: {} },
    });
    return;
  }
  const effectiveCompanyId = callerCompanyId || companyId || null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const colsPerRow = Math.max(1, Math.min(6, Number((seatLayoutJson as any)?.cols) || 3));
    const effectiveLayout = {
      rows: Math.ceil(capacity / colsPerRow),
      cols: colsPerRow,
      aisleAfterCol: (seatLayoutJson as any)?.aisleAfterCol ?? (colsPerRow >= 3 ? colsPerRow - 1 : 1),
      ...seatLayoutJson,
    };

    const result = await client.query(
      `INSERT INTO booking.vehicles (plate_no, type, capacity, seat_layout_json, company_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [plateNo, type, capacity, effectiveLayout, effectiveCompanyId]
    );
    const vehicle = result.rows[0];

    // Generate booking.seats records up to capacity
    let generated = 0;
    let rowNo = 1;
    while (generated < capacity) {
      for (let colNo = 1; colNo <= colsPerRow && generated < capacity; colNo++) {
        const seatLabel = `${rowNo}${String.fromCharCode(64 + colNo)}`;
        const isWindow = colNo === 1 || colNo === colsPerRow;
        const isAisle = colNo === effectiveLayout.aisleAfterCol || colNo === effectiveLayout.aisleAfterCol + 1;
        const isAccessible = rowNo === 1 && colNo === 1;
        await client.query(
          `INSERT INTO booking.seats (vehicle_id, seat_label, row_no, col_no, is_window, is_aisle, is_accessible)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [vehicle.id, seatLabel, rowNo, colNo, isWindow, isAisle, isAccessible]
        );
        generated++;
      }
      rowNo++;
    }

    await client.query('COMMIT');
    res.status(201).json({ vehicle, seatsGenerated: generated });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      res.status(409).json({
        error: { code: 'DUPLICATE_PLATE', message: 'Vehicle with plate number already exists', details: {} },
      });
      return;
    }
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to create vehicle',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  } finally {
    client.release();
  }
});

// PATCH /vehicles/:id - Admin updates a vehicle
bookingRouter.patch('/vehicles/:id', requireAuth, requireRole('admin'), async (req: Request, res: Response) => {
  const vehicleId = parseInt(req.params.id, 10);
  if (isNaN(vehicleId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Vehicle ID must be integer', details: {} } });
    return;
  }

  const parseResult = updateVehicleSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid vehicle update payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { plateNo, type, capacity, active, seatLayoutJson } = parseResult.data;

  try {
    const existingRes = await pool.query('SELECT id, company_id FROM booking.vehicles WHERE id = $1', [vehicleId]);
    if (existingRes.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Vehicle not found', details: {} } });
      return;
    }
    const callerCompanyId = req.user?.companyId;
    if (callerCompanyId && existingRes.rows[0].company_id && Number(existingRes.rows[0].company_id) !== Number(callerCompanyId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Vehicle belongs to another corporate tenant', details: {} } });
      return;
    }
    const updates: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (plateNo !== undefined) {
      updates.push(`plate_no = $${idx++}`);
      values.push(plateNo);
    }
    if (type !== undefined) {
      updates.push(`type = $${idx++}`);
      values.push(type);
    }
    if (capacity !== undefined) {
      updates.push(`capacity = $${idx++}`);
      values.push(capacity);
    }
    if (active !== undefined) {
      updates.push(`active = $${idx++}`);
      values.push(active);
    }
    if (seatLayoutJson !== undefined) {
      updates.push(`seat_layout_json = $${idx++}`);
      values.push(seatLayoutJson);
    }

    if (updates.length === 0) {
      res.status(400).json({ error: { code: 'NO_UPDATES', message: 'No fields provided to update', details: {} } });
      return;
    }

    values.push(vehicleId);
    const query = `UPDATE booking.vehicles SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`;
    const result = await pool.query(query, values);

    if (result.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Vehicle not found', details: {} } });
      return;
    }

    res.status(200).json({ vehicle: result.rows[0] });
  } catch (err: any) {
    if (err.code === '23505') {
      res.status(409).json({
        error: { code: 'DUPLICATE_PLATE', message: 'Vehicle with plate number already exists', details: {} },
      });
      return;
    }
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to update vehicle', details: { error: err.message } },
    });
  }
});

// ============================================================================
// 3. BOOKING CREATION & CANCELLATION (M2-04, M2-06)
// ============================================================================

// POST /trips/:id/bookings - Transactional booking with cutoff, intelligent allocation, and idempotency
bookingRouter.post('/trips/:id/bookings', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const parseResult = bookingSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid booking request payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { partySize, seatIds, requireAccessible } = parseResult.data;
  const userId = req.user!.userId;
  const rawIdempotencyKey = req.headers['idempotency-key'] as string | undefined;
  const idempotencyKey = rawIdempotencyKey ? `booking:${tripId}:${rawIdempotencyKey}` : undefined;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Idempotency replay check
    if (idempotencyKey) {
      const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
      const idemRes = await client.query(
        'SELECT response_json, request_hash FROM booking.idempotency_keys WHERE user_id = $1 AND key = $2',
        [userId, idempotencyKey]
      );
      if (idemRes.rows.length > 0) {
        if (idemRes.rows[0].request_hash !== bodyHash) {
          await client.query('ROLLBACK');
          res.status(422).json({
            error: {
              code: 'IDEMPOTENCY_MISMATCH',
              message: 'Idempotency key reuse with differing request payload',
              details: {},
            },
          });
          return;
        }
        await client.query('ROLLBACK');
        res.status(200).json(idemRes.rows[0].response_json);
        return;
      }
    }

    // 2. Lock trip row & verify status and cutoff
    const tripRes = await client.query(
      `SELECT id, vehicle_id, status, booking_cutoff_at
       FROM booking.shuttle_trips
       WHERE id = $1 FOR UPDATE`,
      [tripId]
    );

    if (tripRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'TRIP_NOT_FOUND', message: 'Trip does not exist', details: {} } });
      return;
    }

    const trip = tripRes.rows[0];

    if (trip.status !== 'scheduled') {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'TRIP_NOT_BOOKABLE', message: `Trip status is '${trip.status}', bookings closed`, details: {} },
      });
      return;
    }

    if (new Date() > new Date(trip.booking_cutoff_at)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'CUTOFF_PASSED', message: 'Booking cutoff time has passed for this trip', details: { cutoff: trip.booking_cutoff_at } },
      });
      return;
    }

    // 3. Check if user already holds an active booking
    const activeBooking = await client.query(
      `SELECT id FROM booking.bookings
       WHERE trip_id = $1 AND user_id = $2 AND status IN ('held', 'confirmed', 'waitlisted')`,
      [tripId, userId]
    );
    if (activeBooking.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'DUPLICATE_BOOKING',
          message: 'User already holds an active booking or waitlist entry on this trip',
          details: { existingBookingId: activeBooking.rows[0].id },
        },
      });
      return;
    }

    // 4. Intelligent seat allocation (M2-04)
    let allocation;
    try {
      allocation = await allocateSeats(client, {
        tripId,
        vehicleId: trip.vehicle_id,
        partySize,
        explicitSeatIds: seatIds,
        requireAccessible,
      });
    } catch (allocErr: any) {
      await client.query('ROLLBACK');
      if (allocErr instanceof SeatAllocationError) {
        res.status(allocErr.status).json({
          error: {
            code: allocErr.code,
            message: allocErr.message,
            details: allocErr.details,
          },
        });
        return;
      }
      throw allocErr;
    }

    const assignedSeats = allocation.seatIds;

    // 5. Create booking record
    const bookingRes = await client.query(
      `INSERT INTO booking.bookings (trip_id, user_id, party_size, status)
       VALUES ($1, $2, $3, 'confirmed')
       RETURNING id, trip_id, user_id, party_size, status, created_at`,
      [tripId, userId, partySize]
    );
    const newBooking = bookingRes.rows[0];

    // 6. Create seat assignments
    for (const seatId of assignedSeats) {
      await client.query(
        `INSERT INTO booking.seat_assignments (booking_id, trip_id, seat_id, status)
         VALUES ($1, $2, $3, 'active')`,
        [newBooking.id, tripId, seatId]
      );
    }

    // 7. Record audit row
    await client.query(
      `INSERT INTO booking.booking_audit (booking_id, from_status, to_status, actor_id, reason)
       VALUES ($1, NULL, 'confirmed', $2, 'Initial booking confirmed')`,
      [newBooking.id, userId]
    );

    // 8. Store idempotency key if provided
    const responsePayload = {
      booking: {
        id: newBooking.id,
        tripId: newBooking.trip_id,
        userId: newBooking.user_id,
        partySize: newBooking.party_size,
        status: newBooking.status,
        assignedSeatIds: assignedSeats,
        allocationType: allocation.allocationType,
        createdAt: newBooking.created_at,
      },
    };

    if (idempotencyKey) {
      const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
      await client.query(
        `INSERT INTO booking.idempotency_keys (key, user_id, request_hash, response_json)
         VALUES ($1, $2, $3, $4)`,
        [idempotencyKey, userId, bodyHash, responsePayload]
      );
    }

    await client.query('COMMIT');

    res.status(201).json(responsePayload);
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Booking creation error:', err);
    if (err.code === '23505') {
      res.status(409).json({
        error: { code: 'CONFLICT', message: 'Seat already assigned or concurrent booking detected', details: {} },
      });
      return;
    }
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to complete booking', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});

// GET /bookings/me - List bookings for current user
bookingRouter.get('/bookings/me', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  try {
    const bookingsResult = await pool.query(
      `SELECT b.id, b.trip_id, b.user_id, b.party_size, b.status, b.created_at,
              st.depart_at, st.arrive_at, sr.name AS route_name,
              sr.origin_name, sr.destination_name,
              v.plate_no, v.type AS vehicle_type,
              COALESCE(
                json_agg(json_build_object('id', s.id, 'label', s.seat_label))
                FILTER (WHERE s.id IS NOT NULL), '[]'
              ) AS seats
       FROM booking.bookings b
       JOIN booking.shuttle_trips st ON st.id = b.trip_id
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       JOIN booking.vehicles v ON v.id = st.vehicle_id
       LEFT JOIN booking.seat_assignments sa ON sa.booking_id = b.id AND sa.status = 'active'
       LEFT JOIN booking.seats s ON s.id = sa.seat_id
       WHERE b.user_id = $1
         AND NOT EXISTS (
           SELECT 1
           FROM booking.hidden_bookings hb
           WHERE hb.booking_id = b.id AND hb.user_id = $1
         )
       GROUP BY b.id, b.user_id, st.depart_at, st.arrive_at, sr.name, sr.origin_name, sr.destination_name, v.plate_no, v.type
       ORDER BY b.created_at DESC`,
      [userId]
    );

    res.status(200).json({ bookings: bookingsResult.rows });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch user bookings', details: { error: err.message } },
    });
  }
});

// GET /bookings/:id - Get specific booking detail
bookingRouter.get('/bookings/:id', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Booking ID must be integer', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const isAdmin = req.user!.role === 'admin';

  try {
    const result = await pool.query(
      `SELECT b.id, b.user_id, b.trip_id, b.party_size, b.status, b.created_at,
              st.depart_at, st.arrive_at, sr.name AS route_name,
              sr.origin_name, sr.destination_name,
              v.plate_no, v.type AS vehicle_type,
              COALESCE(
                json_agg(json_build_object('id', s.id, 'label', s.seat_label))
                FILTER (WHERE s.id IS NOT NULL), '[]'
              ) AS seats
       FROM booking.bookings b
       JOIN booking.shuttle_trips st ON st.id = b.trip_id
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       JOIN booking.vehicles v ON v.id = st.vehicle_id
       LEFT JOIN booking.seat_assignments sa ON sa.booking_id = b.id AND sa.status = 'active'
       LEFT JOIN booking.seats s ON s.id = sa.seat_id
       WHERE b.id = $1
       GROUP BY b.id, st.depart_at, st.arrive_at, sr.name, sr.origin_name, sr.destination_name, v.plate_no, v.type`,
      [bookingId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found', details: {} } });
      return;
    }

    const booking = result.rows[0];
    if (!isAdmin && Number(booking.user_id) !== Number(userId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Access denied to this booking', details: {} } });
      return;
    }

    res.status(200).json({ booking });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch booking', details: process.env.NODE_ENV === 'development' ? { error: err.message } : {} },
    });
  }
});

// GET /bookings/:id/pass - Time-limited HMAC-TOTP boarding pass for booking owner
bookingRouter.get('/bookings/:id/pass', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Booking ID must be integer', details: {} } });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT b.id, b.user_id, b.trip_id, b.status,
              st.depart_at, sr.name AS route_name, u.full_name AS passenger_name,
              COALESCE(
                array_agg(s.seat_label ORDER BY s.seat_label) FILTER (WHERE s.id IS NOT NULL),
                ARRAY[]::text[]
              ) AS seat_labels
       FROM booking.bookings b
       JOIN booking.shuttle_trips st ON st.id = b.trip_id
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       JOIN core.users u ON u.id = b.user_id
       LEFT JOIN booking.seat_assignments sa ON sa.booking_id = b.id AND sa.status = 'active'
       LEFT JOIN booking.seats s ON s.id = sa.seat_id
       WHERE b.id = $1
       GROUP BY b.id, st.depart_at, sr.name, u.full_name`,
      [bookingId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found', details: {} } });
      return;
    }

    const row = result.rows[0];
    if (req.user!.role !== 'admin' && Number(row.user_id) !== Number(req.user!.userId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Access denied to this booking pass', details: {} } });
      return;
    }

    if (!['confirmed', 'boarded'].includes(row.status)) {
      res.status(409).json({
        error: { code: 'PASS_UNAVAILABLE', message: `Boarding pass unavailable for booking in '${row.status}' state`, details: {} },
      });
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const step = Math.floor(nowSec / PASS_STEP_SECONDS);
    const expiresInSeconds = PASS_STEP_SECONDS - (nowSec % PASS_STEP_SECONDS);
    const passCode = computeBookingPassCode(row.id, Number(row.user_id), Number(row.trip_id), step);

    res.status(200).json({
      bookingId: row.id,
      tripId: row.trip_id,
      passCode,
      expiresInSeconds,
      qrPayload: JSON.stringify({ bookingId: row.id, tripId: row.trip_id, passCode }),
      seatLabels: row.seat_labels || [],
      routeName: row.route_name,
      departAt: row.depart_at,
      passengerName: row.passenger_name,
      status: row.status,
    });
  } catch (err: any) {
    console.error('Error in GET /bookings/:id/pass:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to issue boarding pass', details: process.env.NODE_ENV === 'development' ? { error: err.message } : {} },
    });
  }
});

// POST /bookings/:id/hide - Hide an already-cancelled booking for its owner
bookingRouter.post('/bookings/:id/hide', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Booking ID must be integer', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const bookingRes = await client.query(
      'SELECT id, user_id, status FROM booking.bookings WHERE id = $1 FOR UPDATE',
      [bookingId]
    );

    if (bookingRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found', details: {} } });
      return;
    }

    const booking = bookingRes.rows[0];
    if (Number(booking.user_id) !== Number(userId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You cannot remove another user booking', details: {} } });
      return;
    }

    if (booking.status !== 'cancelled') {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'BOOKING_NOT_CANCELLED',
          message: 'Only cancelled bookings can be removed from your list',
          details: { status: booking.status },
        },
      });
      return;
    }

    await client.query(
      `INSERT INTO booking.hidden_bookings (booking_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (booking_id, user_id) DO NOTHING`,
      [bookingId, userId]
    );

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: 'Cancelled booking hidden from your booking list',
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Error hiding cancelled booking:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to remove cancelled booking from your list', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});

// DELETE /bookings/:id - Cancel booking, release seats, and automatically promote waitlisted users (M2-06)
bookingRouter.delete('/bookings/:id', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Booking ID must be integer', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const isAdmin = req.user!.role === 'admin';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock booking row
    const bookingRes = await client.query(
      'SELECT id, user_id, trip_id, status FROM booking.bookings WHERE id = $1 FOR UPDATE',
      [bookingId]
    );

    if (bookingRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Booking not found', details: {} } });
      return;
    }

    const booking = bookingRes.rows[0];

    if (!isAdmin && Number(booking.user_id) !== Number(userId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You cannot cancel another user booking', details: {} } });
      return;
    }

    if (booking.status === 'cancelled') {
      await client.query('ROLLBACK');
      res.status(400).json({ error: { code: 'ALREADY_CANCELLED', message: 'Booking is already cancelled', details: {} } });
      return;
    }

    if (!['confirmed', 'held', 'waitlisted'].includes(booking.status)) {
      await client.query('ROLLBACK');
      res.status(400).json({
        error: {
          code: 'CANCELLATION_NOT_ALLOWED',
          message: `Booking cannot be cancelled while its status is '${booking.status}'`,
          details: { status: booking.status },
        },
      });
      return;
    }

    // 2. Lock trip row and verify cancellation cutoff
    const tripRes = await client.query(
      'SELECT id, vehicle_id, status, booking_cutoff_at FROM booking.shuttle_trips WHERE id = $1 FOR UPDATE',
      [booking.trip_id]
    );
    const trip = tripRes.rows[0];

    if (trip && trip.booking_cutoff_at && new Date() > new Date(trip.booking_cutoff_at) && !isAdmin) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'CANCELLATION_CUTOFF_PASSED',
          message: 'Cancellation cutoff time has passed for this trip',
          details: { cutoff: trip.booking_cutoff_at },
        },
      });
      return;
    }

    // 3. Release seats (and active holds if cancelling a held booking)
    await client.query(
      "UPDATE booking.seat_assignments SET status = 'released' WHERE booking_id = $1",
      [bookingId]
    );

    if (booking.status === 'held') {
      await client.query(
        "UPDATE booking.seat_holds SET status = 'released', updated_at = now() WHERE trip_id = $1 AND user_id = $2 AND status = 'held'",
        [booking.trip_id, booking.user_id]
      );
      await client.query(
        "UPDATE booking.holds SET status = 'released', updated_at = now() WHERE trip_id = $1 AND user_id = $2 AND status = 'held'",
        [booking.trip_id, booking.user_id]
      );
    }

    // 4. Update booking status
    await client.query(
      "UPDATE booking.bookings SET status = 'cancelled', updated_at = now() WHERE id = $1",
      [bookingId]
    );

    // 5. Write audit
    await client.query(
      `INSERT INTO booking.booking_audit (booking_id, from_status, to_status, actor_id, reason)
       VALUES ($1, $2, 'cancelled', $3, 'User cancelled booking')`,
      [bookingId, booking.status, userId]
    );

    // 6. Expire stale holds
    await expireStaleHolds(client, booking.trip_id);

    // 7. Automatic waitlist promotion (M2-06): Oldest eligible party first
    const promotedEntries: any[] = [];
    if (trip && trip.status === 'scheduled') {
      const waitlistRes = await client.query(
        `SELECT id, user_id, party_size, created_at
         FROM booking.waitlist_entries
         WHERE trip_id = $1 AND status = 'waiting'
         ORDER BY created_at ASC
         FOR UPDATE`,
        [booking.trip_id]
      );

      for (const entry of waitlistRes.rows) {
        await client.query('SAVEPOINT promo_entry');
        try {
          const promoAllocation = await allocateSeats(client, {
            tripId: booking.trip_id,
            vehicleId: trip.vehicle_id,
            partySize: entry.party_size,
          });

          // Create confirmed booking for waitlisted employee
          const promoBookingRes = await client.query(
            `INSERT INTO booking.bookings (trip_id, user_id, party_size, status)
             VALUES ($1, $2, $3, 'confirmed')
             RETURNING id, trip_id, user_id, party_size, status, created_at`,
            [booking.trip_id, entry.user_id, entry.party_size]
          );
          const promoBooking = promoBookingRes.rows[0];

          for (const seatId of promoAllocation.seatIds) {
            await client.query(
              `INSERT INTO booking.seat_assignments (booking_id, trip_id, seat_id, status)
               VALUES ($1, $2, $3, 'active')`,
              [promoBooking.id, booking.trip_id, seatId]
            );
          }

          // Mark waitlist entry promoted
          await client.query(
            `UPDATE booking.waitlist_entries
             SET status = 'promoted', promoted_at = now(), booking_id = $1, updated_at = now()
             WHERE id = $2`,
            [promoBooking.id, entry.id]
          );

          // Audit record
          await client.query(
            `INSERT INTO booking.booking_audit (booking_id, from_status, to_status, actor_id, reason)
             VALUES ($1, NULL, 'confirmed', $2, 'Automatically promoted from waitlist upon booking cancellation')`,
            [promoBooking.id, entry.user_id]
          );

          await client.query('RELEASE SAVEPOINT promo_entry');

          promotedEntries.push({
            waitlistId: entry.id,
            userId: entry.user_id,
            bookingId: promoBooking.id,
            seatIds: promoAllocation.seatIds,
          });
        } catch (allocErr: any) {
          await client.query('ROLLBACK TO SAVEPOINT promo_entry');
          if (
            (allocErr instanceof SeatAllocationError &&
              (allocErr.code === 'INSUFFICIENT_CAPACITY' || allocErr.code === 'ACCESSIBLE_SEAT_UNAVAILABLE')) ||
            allocErr?.code === '23505'
          ) {
            // Oversized party or duplicate active booking constraint: skip and evaluate next entry
            continue;
          }
          // Unexpected failure: rethrow so transaction rolls back atomically
          throw allocErr;
        }
      }
    }

    await client.query('COMMIT');

    res.status(200).json({
      success: true,
      message: 'Booking successfully cancelled',
      promotedCount: promotedEntries.length,
      promotions: promotedEntries,
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Error cancelling booking:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to cancel booking', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});

// ============================================================================
// 4. WAITLIST MANAGEMENT (M2-05)
// ============================================================================

// POST /trips/:id/waitlist - Join FIFO waitlist
bookingRouter.post('/trips/:id/waitlist', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const parseResult = waitlistSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid waitlist request payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { partySize } = parseResult.data;
  const userId = req.user!.userId;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock trip
    const tripRes = await client.query(
      'SELECT id, vehicle_id, status, booking_cutoff_at FROM booking.shuttle_trips WHERE id = $1 FOR UPDATE',
      [tripId]
    );
    if (tripRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'TRIP_NOT_FOUND', message: 'Trip does not exist', details: {} } });
      return;
    }
    const trip = tripRes.rows[0];

    if (trip.status !== 'scheduled') {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'TRIP_NOT_BOOKABLE', message: `Trip status is '${trip.status}', waitlist closed`, details: {} },
      });
      return;
    }

    if (new Date() > new Date(trip.booking_cutoff_at)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'CUTOFF_PASSED', message: 'Booking cutoff time has passed for this trip', details: { cutoff: trip.booking_cutoff_at } },
      });
      return;
    }

    // 2. Check if user already holds confirmed booking on this trip
    const activeBooking = await client.query(
      "SELECT id FROM booking.bookings WHERE trip_id = $1 AND user_id = $2 AND status = 'confirmed'",
      [tripId, userId]
    );
    if (activeBooking.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'ALREADY_BOOKED',
          message: 'User already holds a confirmed booking on this trip',
          details: { existingBookingId: activeBooking.rows[0].id },
        },
      });
      return;
    }

    // 3. Check if user already has an active waitlist entry on this trip
    const activeWaitlist = await client.query(
      "SELECT id FROM booking.waitlist_entries WHERE trip_id = $1 AND user_id = $2 AND status = 'waiting'",
      [tripId, userId]
    );
    if (activeWaitlist.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'DUPLICATE_WAITLIST',
          message: 'User is already on the waitlist for this trip',
          details: { existingWaitlistId: activeWaitlist.rows[0].id },
        },
      });
      return;
    }

    // 4. Insert waitlist entry
    const waitlistRes = await client.query(
      `INSERT INTO booking.waitlist_entries (trip_id, user_id, party_size, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'waiting', now(), now())
       RETURNING id, trip_id, user_id, party_size, status, created_at`,
      [tripId, userId, partySize]
    );
    const entry = waitlistRes.rows[0];

    // 5. Calculate queue position (FIFO: count entries with status='waiting' created on or before this entry)
    const posRes = await client.query(
      `SELECT COUNT(*) AS position
       FROM booking.waitlist_entries
       WHERE trip_id = $1 AND status = 'waiting' AND created_at <= $2`,
      [tripId, entry.created_at]
    );
    const position = parseInt(posRes.rows[0]?.position || '1', 10);

    await client.query('COMMIT');

    res.status(201).json({
      waitlist: {
        id: entry.id,
        tripId: entry.trip_id,
        userId: entry.user_id,
        partySize: entry.party_size,
        status: entry.status,
        position,
        createdAt: entry.created_at,
      },
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Waitlist join error:', err);
    if (err.code === '23505') {
      res.status(409).json({
        error: { code: 'DUPLICATE_WAITLIST', message: 'User is already on the waitlist for this trip', details: {} },
      });
      return;
    }
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to join waitlist', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});

// GET /trips/:id/waitlist/me - View own waitlist status for a trip
bookingRouter.get('/trips/:id/waitlist/me', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const userId = req.user!.userId;

  try {
    const result = await pool.query(
      `SELECT w.id, w.trip_id, w.user_id, w.party_size, w.status, w.created_at, w.booking_id,
              (
                SELECT COUNT(*)
                FROM booking.waitlist_entries w2
                WHERE w2.trip_id = w.trip_id AND w2.status = 'waiting' AND w2.created_at <= w.created_at
              ) AS position
       FROM booking.waitlist_entries w
       WHERE w.trip_id = $1 AND w.user_id = $2 AND w.status = 'waiting'`,
      [tripId, userId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'No active waitlist entry found for this user and trip', details: {} },
      });
      return;
    }

    const row = result.rows[0];
    res.status(200).json({
      waitlist: {
        id: row.id,
        tripId: row.trip_id,
        userId: row.user_id,
        partySize: row.party_size,
        status: row.status,
        position: parseInt(row.position, 10),
        bookingId: row.booking_id,
        createdAt: row.created_at,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch waitlist status', details: { error: err.message } },
    });
  }
});

// DELETE /trips/:id/waitlist/me - Leave/withdraw from waitlist
bookingRouter.delete('/trips/:id/waitlist/me', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const entryRes = await client.query(
      "SELECT id, status FROM booking.waitlist_entries WHERE trip_id = $1 AND user_id = $2 AND status = 'waiting' FOR UPDATE",
      [tripId, userId]
    );

    if (entryRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'No active waitlist entry found to cancel', details: {} },
      });
      return;
    }

    const entry = entryRes.rows[0];
    await client.query(
      "UPDATE booking.waitlist_entries SET status = 'cancelled', updated_at = now() WHERE id = $1",
      [entry.id]
    );

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: 'Successfully left the waitlist',
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to leave waitlist', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});

// GET /waitlist/me and GET /trips/waitlist/me - View all active waitlist entries for current user
const getUserWaitlistsHandler = async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  try {
    const result = await pool.query(
      `SELECT w.id, w.trip_id, w.party_size, w.status, w.created_at, w.booking_id,
              st.depart_at, st.arrive_at, sr.name AS route_name,
              sr.origin_name, sr.destination_name,
              v.plate_no, v.type AS vehicle_type,
              (
                SELECT COUNT(*)
                FROM booking.waitlist_entries w2
                WHERE w2.trip_id = w.trip_id AND w2.status = 'waiting' AND w2.created_at <= w.created_at
              ) AS position
       FROM booking.waitlist_entries w
       JOIN booking.shuttle_trips st ON st.id = w.trip_id
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       JOIN booking.vehicles v ON v.id = st.vehicle_id
       WHERE w.user_id = $1 AND w.status = 'waiting'
       ORDER BY w.created_at DESC`,
      [userId]
    );

    res.status(200).json({
      waitlist: result.rows.map((row) => ({
        id: Number(row.id),
        tripId: Number(row.trip_id),
        partySize: Number(row.party_size),
        status: row.status,
        position: Number(row.position),
        createdAt: row.created_at,
        departAt: row.depart_at,
        arriveAt: row.arrive_at,
        routeName: row.route_name,
        originName: row.origin_name,
        destinationName: row.destination_name,
        plateNo: row.plate_no,
        vehicleType: row.vehicle_type,
      })),
    });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch waitlists', details: { error: err.message } },
    });
  }
};

bookingRouter.get('/waitlist/me', requireAuth, requireVerified, getUserWaitlistsHandler);
bookingRouter.get('/trips/waitlist/me', requireAuth, requireVerified, getUserWaitlistsHandler);

// ============================================================================
// 5. TEMPORARY SEAT HOLDS (M2-07)
// ============================================================================

// POST /trips/:id/holds - Create temporary seat hold
bookingRouter.post('/trips/:id/holds', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  if (isNaN(tripId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID must be integer', details: {} } });
    return;
  }

  const parseResult = holdSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid hold request payload',
        details: parseResult.error.flatten().fieldErrors,
      },
    });
    return;
  }

  const { partySize, seatIds, requireAccessible } = parseResult.data;
  const userId = req.user!.userId;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock trip
    const tripRes = await client.query(
      'SELECT id, vehicle_id, status, booking_cutoff_at FROM booking.shuttle_trips WHERE id = $1 FOR UPDATE',
      [tripId]
    );
    if (tripRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'TRIP_NOT_FOUND', message: 'Trip does not exist', details: {} } });
      return;
    }
    const trip = tripRes.rows[0];

    if (trip.status !== 'scheduled') {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'TRIP_NOT_BOOKABLE', message: `Trip status is '${trip.status}', holds not allowed`, details: {} },
      });
      return;
    }

    if (new Date() > new Date(trip.booking_cutoff_at)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'CUTOFF_PASSED', message: 'Booking cutoff time has passed for this trip', details: { cutoff: trip.booking_cutoff_at } },
      });
      return;
    }

    // 2. Check if user already holds confirmed booking on this trip
    const activeBooking = await client.query(
      "SELECT id FROM booking.bookings WHERE trip_id = $1 AND user_id = $2 AND status = 'confirmed'",
      [tripId, userId]
    );
    if (activeBooking.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'ALREADY_BOOKED',
          message: 'User already holds an active booking on this trip',
          details: { existingBookingId: activeBooking.rows[0].id },
        },
      });
      return;
    }

    // 3. Check if user already has an active hold on this trip
    const activeHold = await client.query(
      "SELECT id, expires_at FROM booking.holds WHERE trip_id = $1 AND user_id = $2 AND status = 'held' AND expires_at > now()",
      [tripId, userId]
    );
    if (activeHold.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: {
          code: 'ACTIVE_HOLD_EXISTS',
          message: 'User already holds an active seat hold on this trip',
          details: { existingHoldId: activeHold.rows[0].id, expiresAt: activeHold.rows[0].expires_at },
        },
      });
      return;
    }

    // 4. Expire stale holds
    await expireStaleHolds(client, tripId);

    // 5. Allocate seats
    let allocation;
    try {
      allocation = await allocateSeats(client, {
        tripId,
        vehicleId: trip.vehicle_id,
        partySize,
        explicitSeatIds: seatIds,
        requireAccessible,
      });
    } catch (allocErr: any) {
      await client.query('ROLLBACK');
      if (allocErr instanceof SeatAllocationError) {
        res.status(allocErr.status).json({
          error: { code: allocErr.code, message: allocErr.message, details: allocErr.details },
        });
        return;
      }
      throw allocErr;
    }

    const durationMinutes = HOLD_DURATION_MINUTES;
    const holdRes = await client.query(
      `INSERT INTO booking.holds (trip_id, user_id, party_size, status, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, 'held', now() + ($4 || ' minutes')::interval, now(), now())
       RETURNING id, trip_id, user_id, party_size, status, expires_at, created_at`,
      [tripId, userId, partySize, durationMinutes.toString()]
    );
    const hold = holdRes.rows[0];

    // Insert seat_holds
    for (const seatId of allocation.seatIds) {
      await client.query(
        `INSERT INTO booking.seat_holds (hold_id, trip_id, seat_id, user_id, status, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'held', $5, now(), now())`,
        [hold.id, tripId, seatId, userId, hold.expires_at]
      );
    }

    await client.query('COMMIT');

    const expiresInSeconds = Math.max(0, Math.floor((new Date(hold.expires_at).getTime() - Date.now()) / 1000));

    res.status(201).json({
      hold: {
        id: hold.id,
        tripId: hold.trip_id,
        userId: hold.user_id,
        partySize: hold.party_size,
        status: hold.status,
        expiresAt: hold.expires_at,
        expiresInSeconds,
        seatIds: allocation.seatIds,
        seats: allocation.seats,
        allocationType: allocation.allocationType,
      },
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Hold creation error:', err);
    if (err.code === '23505') {
      res.status(409).json({
        error: { code: 'CONFLICT', message: 'Seat already held or concurrent reservation detected', details: {} },
      });
      return;
    }
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to create seat hold', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});

// GET /trips/:id/holds/:holdId - Retrieve hold details and remaining seconds
bookingRouter.get('/trips/:id/holds/:holdId', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  const holdId = parseInt(req.params.holdId, 10);
  if (isNaN(tripId) || isNaN(holdId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID and Hold ID must be integers', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const isAdmin = req.user!.role === 'admin';

  try {
    await expireStaleHolds(pool as any, tripId);

    const holdRes = await pool.query(
      `SELECT h.id, h.trip_id, h.user_id, h.party_size, h.status, h.expires_at, h.created_at, h.booking_id,
              COALESCE(
                json_agg(json_build_object('id', s.id, 'label', s.seat_label, 'row', s.row_no, 'col', s.col_no))
                FILTER (WHERE s.id IS NOT NULL), '[]'
              ) AS seats
       FROM booking.holds h
       LEFT JOIN booking.seat_holds sh ON sh.hold_id = h.id
       LEFT JOIN booking.seats s ON s.id = sh.seat_id
       WHERE h.id = $1 AND h.trip_id = $2
       GROUP BY h.id`,
      [holdId, tripId]
    );

    if (holdRes.rows.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Hold not found', details: {} } });
      return;
    }

    const hold = holdRes.rows[0];
    if (!isAdmin && Number(hold.user_id) !== Number(userId)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Access denied to this hold', details: {} } });
      return;
    }

    const isExpired = new Date(hold.expires_at) <= new Date() || hold.status === 'expired';
    const expiresInSeconds = isExpired ? 0 : Math.max(0, Math.floor((new Date(hold.expires_at).getTime() - Date.now()) / 1000));

    res.status(200).json({
      hold: {
        id: hold.id,
        tripId: hold.trip_id,
        userId: hold.user_id,
        partySize: hold.party_size,
        status: isExpired && hold.status === 'held' ? 'expired' : hold.status,
        expiresAt: hold.expires_at,
        expiresInSeconds,
        seats: hold.seats,
        bookingId: hold.booking_id,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch hold', details: { error: err.message } },
    });
  }
});

// POST /trips/:id/holds/:holdId/confirm - Confirm active hold into booking
bookingRouter.post('/trips/:id/holds/:holdId/confirm', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  const holdId = parseInt(req.params.holdId, 10);
  if (isNaN(tripId) || isNaN(holdId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID and Hold ID must be integers', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const rawIdempotencyKey = req.headers['idempotency-key'] as string | undefined;
  const idempotencyKey = rawIdempotencyKey ? `hold_confirm:${tripId}:${holdId}:${rawIdempotencyKey}` : undefined;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Idempotency replay check
    if (idempotencyKey) {
      const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');
      const idemRes = await client.query(
        'SELECT response_json, request_hash FROM booking.idempotency_keys WHERE user_id = $1 AND key = $2',
        [userId, idempotencyKey]
      );
      if (idemRes.rows.length > 0) {
        if (idemRes.rows[0].request_hash !== bodyHash) {
          await client.query('ROLLBACK');
          res.status(422).json({
            error: {
              code: 'IDEMPOTENCY_MISMATCH',
              message: 'Idempotency key reuse with differing request payload',
              details: {},
            },
          });
          return;
        }
        await client.query('ROLLBACK');
        res.status(200).json(idemRes.rows[0].response_json);
        return;
      }
    }

    // 1. Lock trip and check status & booking cutoff
    const tripRes = await client.query(
      'SELECT id, vehicle_id, status, booking_cutoff_at FROM booking.shuttle_trips WHERE id = $1 FOR UPDATE',
      [tripId]
    );
    if (tripRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'TRIP_NOT_FOUND', message: 'Trip does not exist', details: {} } });
      return;
    }
    const trip = tripRes.rows[0];
    if (trip.status !== 'scheduled') {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'TRIP_NOT_BOOKABLE', message: `Trip status is '${trip.status}', confirmation not allowed`, details: {} },
      });
      return;
    }
    if (trip.booking_cutoff_at && new Date() > new Date(trip.booking_cutoff_at)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'CUTOFF_PASSED', message: 'Booking cutoff time has passed for this trip', details: { cutoff: trip.booking_cutoff_at } },
      });
      return;
    }

    // 2. Lock hold
    const holdRes = await client.query(
      'SELECT id, trip_id, user_id, party_size, status, expires_at, booking_id FROM booking.holds WHERE id = $1 AND trip_id = $2 FOR UPDATE',
      [holdId, tripId]
    );
    if (holdRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'HOLD_NOT_FOUND', message: 'Seat hold does not exist', details: {} } });
      return;
    }

    const hold = holdRes.rows[0];

    // 3. Verify ownership
    if (Number(hold.user_id) !== Number(userId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You cannot confirm another user hold', details: {} } });
      return;
    }

    // 4. If already confirmed, idempotent return
    if (hold.status === 'confirmed') {
      const existingBookingRes = await client.query(
        `SELECT b.id, b.trip_id, b.user_id, b.party_size, b.status, b.created_at,
                COALESCE(array_agg(sa.seat_id) FILTER (WHERE sa.seat_id IS NOT NULL), '{}') AS assigned_seat_ids
         FROM booking.bookings b
         LEFT JOIN booking.seat_assignments sa ON sa.booking_id = b.id AND sa.status = 'active'
         WHERE b.id = $1
         GROUP BY b.id`,
        [hold.booking_id]
      );
      await client.query('COMMIT');
      const b = existingBookingRes.rows[0];
      res.status(200).json({
        booking: {
          id: b.id,
          tripId: b.trip_id,
          userId: b.user_id,
          partySize: b.party_size,
          status: b.status,
          assignedSeatIds: b.assigned_seat_ids,
          createdAt: b.created_at,
        },
      });
      return;
    }

    // 5. Verify hold is active and unexpired (persist expiration instead of rolling back)
    if (hold.status !== 'held' || new Date(hold.expires_at) <= new Date()) {
      if (hold.status === 'held') {
        await client.query("UPDATE booking.holds SET status = 'expired', updated_at = now() WHERE id = $1", [holdId]);
        await client.query("UPDATE booking.seat_holds SET status = 'expired', updated_at = now() WHERE hold_id = $1", [holdId]);
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      res.status(409).json({
        error: {
          code: 'HOLD_EXPIRED',
          message: 'Seat hold has expired or is no longer valid',
          details: { status: hold.status === 'held' ? 'expired' : hold.status, expiresAt: hold.expires_at },
        },
      });
      return;
    }

    // 6. Fetch held seats
    const seatsRes = await client.query(
      "SELECT seat_id FROM booking.seat_holds WHERE hold_id = $1 AND status = 'held'",
      [holdId]
    );
    const heldSeatIds: number[] = seatsRes.rows.map((r) => r.seat_id);
    if (heldSeatIds.length === 0) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: { code: 'HOLD_EMPTY', message: 'No active held seats found for this hold', details: {} },
      });
      return;
    }

    // 7. Create booking
    const bookingRes = await client.query(
      `INSERT INTO booking.bookings (trip_id, user_id, party_size, status)
       VALUES ($1, $2, $3, 'confirmed')
       RETURNING id, trip_id, user_id, party_size, status, created_at`,
      [tripId, userId, hold.party_size]
    );
    const newBooking = bookingRes.rows[0];

    // 8. Convert seat_holds to seat_assignments
    for (const seatId of heldSeatIds) {
      await client.query(
        `INSERT INTO booking.seat_assignments (booking_id, trip_id, seat_id, status)
         VALUES ($1, $2, $3, 'active')`,
        [newBooking.id, tripId, seatId]
      );
    }

    // 9. Update hold to confirmed
    await client.query(
      `UPDATE booking.holds
       SET status = 'confirmed', confirmed_at = now(), booking_id = $1, updated_at = now()
       WHERE id = $2`,
      [newBooking.id, holdId]
    );
    await client.query(
      "UPDATE booking.seat_holds SET status = 'confirmed', updated_at = now() WHERE hold_id = $1",
      [holdId]
    );

    // 10. Audit record
    await client.query(
      `INSERT INTO booking.booking_audit (booking_id, from_status, to_status, actor_id, reason)
       VALUES ($1, 'held', 'confirmed', $2, 'Hold confirmed by user')`,
      [newBooking.id, userId]
    );

    const responsePayload = {
      booking: {
        id: newBooking.id,
        tripId: newBooking.trip_id,
        userId: newBooking.user_id,
        partySize: newBooking.party_size,
        status: newBooking.status,
        assignedSeatIds: heldSeatIds,
        createdAt: newBooking.created_at,
      },
    };

    if (idempotencyKey) {
      const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');
      await client.query(
        `INSERT INTO booking.idempotency_keys (key, user_id, request_hash, response_json)
         VALUES ($1, $2, $3, $4)`,
        [idempotencyKey, userId, bodyHash, responsePayload]
      );
    }

    await client.query('COMMIT');
    res.status(200).json(responsePayload);
  } catch (err: any) {
    await client.query('ROLLBACK');
    console.error('Hold confirmation error:', err);
    if (err.code === '23505') {
      res.status(409).json({
        error: { code: 'CONFLICT', message: 'Booking or seat assignment conflict detected', details: {} },
      });
      return;
    }
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to confirm seat hold',
        details: process.env.NODE_ENV === 'development' ? { error: err.message } : {},
      },
    });
  } finally {
    client.release();
  }
});

// DELETE /trips/:id/holds/:holdId - Release hold early
bookingRouter.delete('/trips/:id/holds/:holdId', requireAuth, requireVerified, async (req: Request, res: Response) => {
  const tripId = parseInt(req.params.id, 10);
  const holdId = parseInt(req.params.holdId, 10);
  if (isNaN(tripId) || isNaN(holdId)) {
    res.status(400).json({ error: { code: 'INVALID_ID', message: 'Trip ID and Hold ID must be integers', details: {} } });
    return;
  }

  const userId = req.user!.userId;
  const isAdmin = req.user!.role === 'admin';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const holdRes = await client.query(
      'SELECT id, user_id, status FROM booking.holds WHERE id = $1 AND trip_id = $2 FOR UPDATE',
      [holdId, tripId]
    );

    if (holdRes.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Hold not found', details: {} } });
      return;
    }

    const hold = holdRes.rows[0];
    if (!isAdmin && Number(hold.user_id) !== Number(userId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You cannot release another user hold', details: {} } });
      return;
    }

    if (hold.status === 'held') {
      await client.query("UPDATE booking.holds SET status = 'released', updated_at = now() WHERE id = $1", [holdId]);
      await client.query("UPDATE booking.seat_holds SET status = 'released', updated_at = now() WHERE hold_id = $1", [holdId]);
    }

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: 'Hold successfully released' });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to release hold', details: { error: err.message } },
    });
  } finally {
    client.release();
  }
});
