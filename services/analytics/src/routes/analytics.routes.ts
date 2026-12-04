import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { requireAuth, requireRole } from '../middleware/auth';

export const analyticsRouter = Router();

// Apply auth to all company analytics endpoints
analyticsRouter.use(requireAuth);
analyticsRouter.use(requireRole(['admin']));

function resolveAdminCompanyId(req: Request, res: Response): number | null {
  const companyId = req.user?.companyId;
  if (!companyId || !Number.isInteger(Number(companyId)) || Number(companyId) <= 0) {
    res.status(403).json({
      error: {
        code: 'MISSING_TENANT_CONTEXT',
        message: 'Company context is required for corporate analytics queries',
        details: {},
      },
    });
    return null;
  }
  return Number(companyId);
}

function parseDateRange(
  req: Request,
  res: Response
): { fromDate: string; toDate: string } | null {
  const today = new Date().toISOString().slice(0, 10);
  const fromDate = (req.query.from as string) || '2026-01-01';
  const toDate = (req.query.to as string) || today;

  const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoDateRe.test(fromDate) || !isoDateRe.test(toDate)) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Date parameters from and to must use YYYY-MM-DD format',
        details: { from: fromDate, to: toDate },
      },
    });
    return null;
  }

  const dFrom = new Date(`${fromDate}T00:00:00Z`);
  const dTo = new Date(`${toDate}T00:00:00Z`);
  if (isNaN(dFrom.getTime()) || isNaN(dTo.getTime()) || dFrom > dTo) {
    res.status(400).json({
      error: {
        code: 'INVALID_DATE_RANGE',
        message: 'Start date (from) must be a valid date on or before end date (to)',
        details: { from: fromDate, to: toDate },
      },
    });
    return null;
  }

  return { fromDate, toDate };
}

function safeCsvCell(value: any): string {
  const raw = String(value ?? '');
  const escaped = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return JSON.stringify(escaped);
}

/**
 * GET /analytics/summary
 * Returns high-level ESG and operational KPI cards for the caller's company.
 * Query reads exclusively from fast materialized views.
 */
analyticsRouter.get('/summary', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;
    const range = parseDateRange(req, res);
    if (!range) return;
    const { fromDate, toDate } = range;

    // 1. Query Trips and Distance from mv_trips_by_department_day
    const tripsRes = await pool.query(
      `SELECT 
         COALESCE(SUM(total_trips), 0)::INT AS "totalTrips",
         COALESCE(SUM(total_riders), 0)::INT AS "totalRiders",
         COALESCE(SUM(total_distance_km), 0)::REAL AS "totalDistanceKm",
         COALESCE(SUM(total_co2_avoided_kg), 0)::REAL AS "totalCo2AvoidedKg"
       FROM analytics.mv_trips_by_department_day
       WHERE company_id = $1 AND day >= $2::DATE AND day <= $3::DATE`,
      [companyId, fromDate, toDate]
    );

    // 2. Query Occupancy from mv_occupancy_by_route_day
    const occRes = await pool.query(
      `SELECT 
         COALESCE(ROUND(AVG(avg_occupancy)::numeric, 2), 1.0)::REAL AS "avgOccupancy",
         COALESCE(ROUND(AVG(seat_utilisation_pct)::numeric, 1), 0.0)::REAL AS "seatUtilisationPct"
       FROM analytics.mv_occupancy_by_route_day
       WHERE company_id = $1 AND day >= $2::DATE AND day <= $3::DATE`,
      [companyId, fromDate, toDate]
    );

    // 3. Query Fuel Reimbursement from mv_fuel_reimbursed_month
    const fuelRes = await pool.query(
      `SELECT 
         COALESCE(SUM(total_fuel_reimbursed_minor), 0)::BIGINT AS "fuelReimbursedMinor",
         COALESCE(SUM(total_fuel_reimbursed_lkr), 0)::REAL AS "fuelReimbursedLkr"
       FROM analytics.mv_fuel_reimbursed_month
       WHERE company_id = $1`,
      [companyId]
    );

    const tripData = tripsRes.rows[0];
    const occData = occRes.rows[0];
    const fuelData = fuelRes.rows[0];

    // Tree-equivalent offset (1 mature tropical tree absorbs ~21.77 kg CO2 / year)
    const treeEquivalent = Number((tripData.totalCo2AvoidedKg / 21.77).toFixed(1));

    res.json({
      data: {
        companyId,
        period: { from: fromDate, to: toDate },
        kpis: {
          totalTrips: tripData.totalTrips,
          totalRiders: tripData.totalRiders,
          totalDistanceKm: tripData.totalDistanceKm,
          avgOccupancy: occData.avgOccupancy,
          seatUtilisationPct: occData.seatUtilisationPct,
          fuelReimbursedMinor: parseInt(fuelData.fuelReimbursedMinor, 10),
          fuelReimbursedLkr: fuelData.fuelReimbursedLkr,
          totalCo2AvoidedKg: tripData.totalCo2AvoidedKg,
          treeEquivalentSaved: treeEquivalent,
        },
      },
    });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to fetch analytics summary' : err.message,
        details: {},
      },
    });
  }
});

/**
 * GET /analytics/by-department
 * Returns trips, riders, and carbon savings broken down by corporate department.
 */
analyticsRouter.get('/by-department', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;
    const range = parseDateRange(req, res);
    if (!range) return;
    const { fromDate, toDate } = range;

    const resDb = await pool.query(
      `SELECT 
         department,
         SUM(total_trips)::INT AS "totalTrips",
         SUM(total_riders)::INT AS "totalRiders",
         ROUND(SUM(total_distance_km)::numeric, 2)::REAL AS "totalDistanceKm",
         ROUND(SUM(total_co2_avoided_kg)::numeric, 2)::REAL AS "totalCo2AvoidedKg"
       FROM analytics.mv_trips_by_department_day
       WHERE company_id = $1 AND day >= $2::DATE AND day <= $3::DATE
       GROUP BY department
       ORDER BY "totalTrips" DESC`,
      [companyId, fromDate, toDate]
    );

    res.json({
      data: {
        companyId,
        departments: resDb.rows,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to fetch department breakdown' : err.message,
        details: {},
      },
    });
  }
});

/**
 * GET /analytics/timeseries
 * Returns daily or monthly trend metrics for charting.
 */
analyticsRouter.get('/timeseries', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;
    const granularity = (req.query.granularity as string) || 'day';
    if (granularity !== 'day' && granularity !== 'month') {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'granularity must be day or month', details: {} },
      });
      return;
    }

    if (granularity === 'month') {
      const resDb = await pool.query(
        `SELECT 
           month_bucket AS "month",
           total_co2_kg AS "co2Kg",
           total_co2_avoided_kg AS "co2AvoidedKg",
           completed_trips AS "completedTrips"
         FROM analytics.mv_co2_by_company_month
         WHERE company_id = $1
         ORDER BY month_bucket ASC`,
        [companyId]
      );
      res.json({ data: { companyId, granularity, series: resDb.rows } });
      return;
    }

    // Daily timeseries
    const resDb = await pool.query(
      `SELECT 
         day,
         SUM(total_trips)::INT AS "trips",
         SUM(total_riders)::INT AS "riders",
         ROUND(SUM(total_distance_km)::numeric, 2)::REAL AS "distanceKm",
         ROUND(SUM(total_co2_avoided_kg)::numeric, 2)::REAL AS "co2AvoidedKg"
       FROM analytics.mv_trips_by_department_day
       WHERE company_id = $1
       GROUP BY day
       ORDER BY day ASC
       LIMIT 90`,
      [companyId]
    );

    res.json({ data: { companyId, granularity: 'day', series: resDb.rows } });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to fetch timeseries' : err.message,
        details: {},
      },
    });
  }
});

/**
 * GET /analytics/by-zone
 * Returns trip volume and carbon avoided broken down by spatial zones.
 */
analyticsRouter.get('/by-zone', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;
    const resDb = await pool.query(
      `SELECT 
         oz.id AS "originZoneId",
         oz.name AS "originZoneName",
         dz.id AS "destZoneId",
         dz.name AS "destZoneName",
         COUNT(ft.trip_id)::INT AS "totalTrips",
         ROUND(SUM(ft.distance_km)::numeric, 2)::REAL AS "totalDistanceKm",
         ROUND(SUM(ft.co2_avoided_kg)::numeric, 2)::REAL AS "totalCo2AvoidedKg"
       FROM analytics.fact_trips ft
       LEFT JOIN analytics.zones oz ON oz.id = ft.origin_zone_id
       LEFT JOIN analytics.zones dz ON dz.id = ft.dest_zone_id
       WHERE ft.company_id = $1
       GROUP BY oz.id, oz.name, dz.id, dz.name
       ORDER BY "totalTrips" DESC
       LIMIT 50`,
      [companyId]
    );

    res.json({
      data: {
        companyId,
        zones: resDb.rows,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to fetch zone breakdown' : err.message,
        details: {},
      },
    });
  }
});

/**
 * GET /analytics/export
 * Exports analytical facts as CSV or JSON format.
 */
analyticsRouter.get('/export', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;
    const format = (req.query.format as string) || 'json';

    const resDb = await pool.query(
      `SELECT 
         trip_id AS "tripId", department, kind, started_at AS "startedAt",
         distance_km AS "distanceKm", occupancy, seats_used AS "seatsUsed",
         (fuel_reimbursed_minor / 100.0)::REAL AS "fuelReimbursedLkr",
         co2_kg AS "co2Kg", co2_avoided_kg AS "co2AvoidedKg"
       FROM analytics.fact_trips
       WHERE company_id = $1
       ORDER BY started_at DESC
       LIMIT 1000`,
      [companyId]
    );

    if (format === 'csv') {
      const headers = ['tripId', 'department', 'kind', 'startedAt', 'distanceKm', 'occupancy', 'seatsUsed', 'fuelReimbursedLkr', 'co2Kg', 'co2AvoidedKg'];
      const rows = resDb.rows.map((r: any) => headers.map((h) => safeCsvCell(r[h])).join(','));
      const csv = [headers.join(','), ...rows].join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="company_${companyId}_esg_export.csv"`);
      res.send(csv);
      return;
    }

    res.json({ data: resDb.rows });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'EXPORT_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to export ESG analytics' : err.message,
        details: {},
      },
    });
  }
});

/**
 * GET /analytics/employees
 * Returns real enrolled corporate users and confirmed/boarded booking counts for caller's company.
 */
analyticsRouter.get('/employees', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;

    const [companyRes, usersRes] = await Promise.all([
      pool.query(
        `SELECT id, name, email_domains AS "emailDomains"
         FROM core.companies
         WHERE id = $1`,
        [companyId]
      ),
      pool.query(
        `SELECT
           u.id,
           u.full_name AS "fullName",
           u.email,
           u.role,
           u.phone,
           u.corporate_verified AS "corporateVerified",
           u.created_at AS "createdAt",
           COUNT(b.id) FILTER (WHERE b.status IN ('confirmed', 'boarded'))::INT AS "activeBookingsCount"
         FROM core.users u
         LEFT JOIN booking.bookings b ON b.user_id = u.id
         WHERE u.company_id = $1
         GROUP BY u.id, u.full_name, u.email, u.role, u.phone, u.corporate_verified, u.created_at
         ORDER BY u.full_name ASC`,
        [companyId]
      ),
    ]);

    res.json({
      data: {
        companyId,
        companyName: companyRes.rows[0]?.name || null,
        employees: usersRes.rows,
      },
    });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to fetch corporate employee roster' : err.message,
        details: {},
      },
    });
  }
});

const ConsentUpdateSchema = z.object({
  sharedForUrbanPlanning: z.boolean(),
});

/**
 * GET /analytics/consent
 * Returns organization profile and urban planning data-sharing consent settings.
 */
analyticsRouter.get('/consent', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;

    const result = await pool.query(
      `SELECT
         c.id AS "companyId",
         c.name AS "companyName",
         c.email_domains AS "emailDomains",
         COALESCE(cc.shared_for_urban_planning, true) AS "sharedForUrbanPlanning",
         cc.consented_at AS "consentedAt",
         cc.updated_at AS "updatedAt"
       FROM core.companies c
       LEFT JOIN analytics.company_consent cc ON cc.company_id = c.id
       WHERE c.id = $1`,
      [companyId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({
        error: { code: 'COMPANY_NOT_FOUND', message: 'Company record not found', details: {} },
      });
      return;
    }

    res.json({ data: result.rows[0] });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to fetch company consent settings' : err.message,
        details: {},
      },
    });
  }
});

/**
 * PUT /analytics/consent
 * Updates whether company commute flows may be aggregated into differential privacy planning queries.
 */
analyticsRouter.put('/consent', async (req: Request, res: Response) => {
  try {
    const companyId = resolveAdminCompanyId(req, res);
    if (!companyId) return;

    const parsed = ConsentUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'sharedForUrbanPlanning boolean is required',
          details: parsed.error.flatten().fieldErrors,
        },
      });
      return;
    }

    const result = await pool.query(
      `INSERT INTO analytics.company_consent (company_id, shared_for_urban_planning, consented_at, updated_at)
       VALUES ($1, $2, now(), now())
       ON CONFLICT (company_id) DO UPDATE SET
         shared_for_urban_planning = EXCLUDED.shared_for_urban_planning,
         updated_at = now()
       RETURNING
         company_id AS "companyId",
         shared_for_urban_planning AS "sharedForUrbanPlanning",
         consented_at AS "consentedAt",
         updated_at AS "updatedAt"`,
      [companyId, parsed.data.sharedForUrbanPlanning]
    );

    res.json({ data: result.rows[0] });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'DATABASE_ERROR',
        message: process.env.NODE_ENV === 'production' ? 'Failed to update company consent settings' : err.message,
        details: {},
      },
    });
  }
});
