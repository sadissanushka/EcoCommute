import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { config } from '../config';
import { roomManager } from '../websocket/rooms';
import { sendDueTripEndNotices } from './tripNotifier';

/**
 * Trip watchdog (Module 4). The fix-driven detectors (deviation ladder, stall, trip end) can only
 * react when a fix arrives, so they are blind to the two failures that produce no fixes at all:
 *
 *  - SIGNAL LOST: the tracked stream of an active trip (the driver's, or any participant's on a
 *    driverless trip; same rule as anomalyService.shouldEvaluate) has been silent for
 *    SIGNAL_LOST_SEC. Raised once per silent gap; 'signal_restored' is logged when fixes resume.
 *  - OVERDUE: a tracked shuttle trip with a published corridor (so arrival is detectable) has
 *    not reached its terminus OVERDUE_GRACE_MIN after its planned arrival. Raised once per trip.
 *
 * Everything is derived from real rows (tracking_points, booking.shuttle_trips, anomaly_log) on a
 * periodic sweep, and de-duplicated through anomaly_log itself, so a restart neither repeats nor
 * loses an alert. A transaction-scoped advisory lock keeps concurrent replicas from double-raising.
 */

export type WatchdogLevel = 'signal_lost' | 'signal_restored' | 'overdue';

export interface WatchdogEvent {
  anomalyId: number;
  level: WatchdogLevel;
  tripId: number;
  companyId: number | null;
  userId: number | null;
  lat: number | null;
  lng: number | null;
  details: Record<string, unknown>;
}

export interface SweepOptions {
  /** Evaluation time; defaults to the database clock. */
  now?: Date;
  /** Restrict the sweep to these core trip ids (used by tests on a shared database). */
  tripIds?: number[];
}

const WATCHDOG_LOCK_KEY = 4_400_001;

/**
 * Active trips with a fix inside the lookback window, each with the latest fix of its tracked
 * stream. $1 = now, $2 = lookback minutes, $3 = trip id filter (NULL = all).
 */
const WATCHED_TRIPS = `
  watched AS (
    SELECT t.id AS trip_id, t.company_id, st.arrive_at AS planned_end,
           lf.user_id, lf.recorded_at AS last_fix_at, lf.lat, lf.lng
    FROM core.trips t
    LEFT JOIN booking.shuttle_trips st ON st.id = t.shuttle_trip_id
    CROSS JOIN LATERAL (
      SELECT tp.user_id, tp.recorded_at, ST_Y(tp.geom) AS lat, ST_X(tp.geom) AS lng
      FROM safety.tracking_points tp
      WHERE tp.trip_id = t.id AND (t.driver_user_id IS NULL OR tp.user_id = t.driver_user_id)
      ORDER BY tp.recorded_at DESC
      LIMIT 1
    ) lf
    WHERE t.status NOT IN ('completed', 'cancelled')
      AND COALESCE(st.status, 'scheduled') NOT IN ('completed', 'cancelled')
      AND ($3::bigint[] IS NULL OR t.id = ANY($3::bigint[]))
      AND t.id IN (
        SELECT DISTINCT trip_id FROM safety.tracking_points
        WHERE recorded_at > $1::timestamptz - make_interval(mins => $2::int)
      )
  )`;

const RETURN_EVENT = `
  SELECT i.id, i.level, i.trip_id, t.company_id, i.user_id, i.details,
         ST_Y(i.geom) AS lat, ST_X(i.geom) AS lng
  FROM ins i JOIN core.trips t ON t.id = i.trip_id
  ORDER BY i.id`;

/** Raises signal_lost for streams silent longer than the threshold, once per silent gap. */
const SIGNAL_LOST_SQL = `
  WITH ${WATCHED_TRIPS},
  lost AS (
    SELECT w.* FROM watched w
    WHERE w.last_fix_at < $1::timestamptz - make_interval(secs => $4::int)
      -- past planned arrival + grace the trip is the overdue check's business, not a lost signal
      AND (w.planned_end IS NULL OR $1::timestamptz <= w.planned_end + make_interval(mins => $5::int))
      AND NOT EXISTS (
        SELECT 1 FROM safety.anomaly_log a
        WHERE a.trip_id = w.trip_id AND a.level = 'signal_lost'
          AND (a.details->>'lastFixAt')::timestamptz >= w.last_fix_at
      )
  ),
  ins AS (
    INSERT INTO safety.anomaly_log (trip_id, user_id, level, geom, details)
    SELECT trip_id, user_id, 'signal_lost', ST_SetSRID(ST_MakePoint(lng, lat), 4326),
           jsonb_build_object(
             'lastFixAt', last_fix_at,
             'silentSec', floor(extract(epoch FROM $1::timestamptz - last_fix_at))::int)
    FROM lost
    RETURNING *
  )
  ${RETURN_EVENT}`;

/** Closes open signal_lost episodes whose tracked stream has produced a newer fix. */
const SIGNAL_RESTORED_SQL = `
  WITH latest AS (
    SELECT DISTINCT ON (a.trip_id) a.id, a.trip_id, a.level, (a.details->>'lastFixAt')::timestamptz AS lost_fix_at
    FROM safety.anomaly_log a
    WHERE a.level IN ('signal_lost', 'signal_restored')
      AND a.created_at > $1::timestamptz - make_interval(mins => $2::int)
      AND ($3::bigint[] IS NULL OR a.trip_id = ANY($3::bigint[]))
    ORDER BY a.trip_id, a.id DESC
  ),
  restored AS (
    SELECT l.id AS lost_id, l.trip_id, l.lost_fix_at, f.user_id, f.recorded_at, f.lat, f.lng
    FROM latest l
    JOIN core.trips t ON t.id = l.trip_id
    CROSS JOIN LATERAL (
      SELECT tp.user_id, tp.recorded_at, ST_Y(tp.geom) AS lat, ST_X(tp.geom) AS lng
      FROM safety.tracking_points tp
      WHERE tp.trip_id = l.trip_id AND (t.driver_user_id IS NULL OR tp.user_id = t.driver_user_id)
        AND tp.recorded_at > l.lost_fix_at
      ORDER BY tp.recorded_at
      LIMIT 1
    ) f
    WHERE l.level = 'signal_lost'
  ),
  ins AS (
    INSERT INTO safety.anomaly_log (trip_id, user_id, level, geom, details)
    SELECT trip_id, user_id, 'signal_restored', ST_SetSRID(ST_MakePoint(lng, lat), 4326),
           jsonb_build_object(
             'lostAnomalyId', lost_id,
             'resumedAt', recorded_at,
             'gapSec', floor(extract(epoch FROM recorded_at - lost_fix_at))::int)
    FROM restored
    RETURNING *
  )
  ${RETURN_EVENT}`;

/** Raises overdue once per tracked shuttle trip that is past planned arrival + grace. */
const OVERDUE_SQL = `
  WITH ${WATCHED_TRIPS},
  late AS (
    SELECT w.* FROM watched w
    WHERE w.planned_end IS NOT NULL
      AND $1::timestamptz > w.planned_end + make_interval(mins => $4::int)
      AND EXISTS (SELECT 1 FROM safety.route_boundaries rb WHERE rb.trip_id = w.trip_id)
      AND NOT EXISTS (SELECT 1 FROM safety.anomaly_log a WHERE a.trip_id = w.trip_id AND a.level = 'overdue')
  ),
  ins AS (
    INSERT INTO safety.anomaly_log (trip_id, user_id, level, geom, details)
    SELECT trip_id, user_id, 'overdue', ST_SetSRID(ST_MakePoint(lng, lat), 4326),
           jsonb_build_object(
             'plannedArrival', planned_end,
             'overdueMin', floor(extract(epoch FROM $1::timestamptz - planned_end) / 60)::int,
             'lastFixAt', last_fix_at)
    FROM late
    RETURNING *
  )
  ${RETURN_EVENT}`;

function mapEvent(row: any): WatchdogEvent {
  return {
    anomalyId: Number(row.id),
    level: row.level,
    tripId: Number(row.trip_id),
    companyId: row.company_id === null ? null : Number(row.company_id),
    userId: row.user_id === null ? null : Number(row.user_id),
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    details: row.details ?? {},
  };
}

/** Trip-room / admin-room message for a watchdog event (protocol v1 'anomaly' / 'admin_alert'). */
export function watchdogMessage(ev: WatchdogEvent, timestamp: string) {
  return {
    v: 1,
    type: 'anomaly',
    anomalyId: ev.anomalyId,
    tripId: ev.tripId,
    userId: ev.userId,
    level: ev.level,
    lat: ev.lat,
    lng: ev.lng,
    ...ev.details,
    timestamp,
  };
}

function broadcast(ev: WatchdogEvent): void {
  const msg = watchdogMessage(ev, new Date().toISOString());
  roomManager.broadcastToRoom(`trip:${ev.tripId}`, msg);
  if (ev.companyId !== null) roomManager.broadcastToRoom(`company-admins:${ev.companyId}`, { ...msg, type: 'admin_alert' });
}

/**
 * One watchdog pass. Returns the events it raised (already logged and broadcast), or an empty
 * list when another instance holds the sweep lock.
 */
export async function runWatchdogSweep(opts: SweepOptions = {}): Promise<WatchdogEvent[]> {
  const client: PoolClient = await pool.connect();
  const events: WatchdogEvent[] = [];
  try {
    await client.query('BEGIN');
    const lock = await client.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [WATCHDOG_LOCK_KEY]);
    if (!lock.rows[0].ok) {
      await client.query('ROLLBACK');
      return [];
    }
    const now = opts.now ?? (await client.query('SELECT now() AS now')).rows[0].now;
    const params = [
      now,
      config.watchdogLookbackMin,
      opts.tripIds && opts.tripIds.length ? opts.tripIds : null,
    ];
    // Restore before detecting loss, so a stream that resumed and went silent again in the same
    // interval is closed and re-opened in order.
    const restored = await client.query(SIGNAL_RESTORED_SQL, params);
    const lost = await client.query(SIGNAL_LOST_SQL, [...params, config.signalLostSec, config.overdueGraceMin]);
    const overdue = await client.query(OVERDUE_SQL, [...params, config.overdueGraceMin]);
    await client.query('COMMIT');
    events.push(...restored.rows.map(mapEvent), ...lost.rows.map(mapEvent), ...overdue.rows.map(mapEvent));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  events.forEach(broadcast);
  return events;
}

export function startWatchdog(): NodeJS.Timeout {
  const run = () => {
    runWatchdogSweep()
      .then((evs) => {
        for (const ev of evs) console.log(`[Watchdog] ${ev.level} trip=${ev.tripId} anomaly=${ev.anomalyId}`);
      })
      .catch((err) => console.error('[Watchdog] Sweep failed:', err.message));
    // Same cadence: arrival emails for opted-in users whose trip has completed.
    sendDueTripEndNotices().catch((err) => console.error('[TripNotifier] End-notice sweep failed:', err.message));
  };
  const t = setInterval(run, config.watchdogIntervalMs);
  t.unref();
  return t;
}
