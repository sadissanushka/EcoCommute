import { pool } from '../db/pool';
import { config } from '../config';
import { pointToRouteDistanceMeters } from '../detector/routeDistance';
import { TripDetectorStateMachine, DetectorTransition } from '../detector/escalationLadder';
import { MovementDetector, MovementEvent } from '../detector/movementDetector';
import { roomManager } from '../websocket/rooms';
import { getCorridor } from './corridorService';
import { sosService } from './sosService';
import { CoreTrip, markTripCompleted } from './tripRegistry';
import { AnomalyLevel, AuthUser } from '../types';

interface TrackedStream {
  deviation: TripDetectorStateMachine | null; // null when no corridor is published
  movement: MovementDetector;
  lastSegmentIndex: number;
}

/** Detector state per (trip, tracked user). */
const streams = new Map<string, TrackedStream>();
const key = (tripId: number, userId: number) => `${tripId}:${userId}`;

export function resetTripStreams(tripId: number): void {
  for (const k of streams.keys()) if (k.startsWith(`${tripId}:`)) streams.delete(k);
}

export function activeStreamCount(): number {
  return streams.size;
}

/**
 * The vehicle's position is what the corridor describes, so detection runs on the driver's
 * stream. Trips with no assigned driver fall back to evaluating every participant's stream.
 */
export function shouldEvaluate(trip: CoreTrip, userId: number): boolean {
  return trip.driverUserId === null || trip.driverUserId === userId;
}

async function getStream(tripId: number, userId: number): Promise<TrackedStream> {
  const k = key(tripId, userId);
  const existing = streams.get(k);
  if (existing) return existing;
  const corridor = await getCorridor(tripId);
  const stream: TrackedStream = {
    deviation: corridor
      ? new TripDetectorStateMachine({
          mildThresholdMeters: corridor.mildThresholdM,
          severeThresholdMeters: corridor.severeThresholdM,
        })
      : null,
    movement: new MovementDetector(corridor ? corridor.coordinates : null, {
      stallSpeedMps: config.stallSpeedMps,
      stallRadiusM: config.stallRadiusM,
      stallMinDurationSec: config.stallMinDurationSec,
      tripEndRadiusM: config.tripEndRadiusM,
      tripEndDwellSec: config.tripEndDwellSec,
    }),
    lastSegmentIndex: 0,
  };
  streams.set(k, stream);
  return stream;
}

async function logAnomaly(
  tripId: number,
  userId: number,
  level: AnomalyLevel,
  lat: number,
  lng: number,
  distanceM: number | null,
  details: Record<string, unknown>
): Promise<number> {
  const res = await pool.query(
    `INSERT INTO safety.anomaly_log (trip_id, user_id, level, distance_m, geom, details)
     VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326), $7)
     RETURNING id`,
    [tripId, userId, level, distanceM, lng, lat, JSON.stringify(details)]
  );
  return Number(res.rows[0].id);
}

export interface Fix {
  lat: number;
  lng: number;
  speedMps?: number;
  accuracyM?: number;
  recordedAt: string;
}

/**
 * Runs all detectors for one GPS fix and performs the resulting side effects
 * (anomaly log rows, WebSocket alerts, auto-SOS, trip completion).
 */
export async function processFix(trip: CoreTrip, user: AuthUser, fix: Fix): Promise<void> {
  if (!shouldEvaluate(trip, user.id) || trip.status === 'completed') return;

  const stream = await getStream(trip.id, user.id);
  const tripRoom = `trip:${trip.id}`;
  const adminRoom = `company-admins:${trip.companyId}`;
  const now = new Date().toISOString();

  // ---- 1. Route deviation ladder ----
  if (stream.deviation) {
    const corridor = (await getCorridor(trip.id))!;
    const dist = pointToRouteDistanceMeters(fix, corridor.coordinates, {
      startIndex: stream.lastSegmentIndex,
      windowSize: 50,
    });
    stream.lastSegmentIndex = dist.nearestSegmentIndex;
    const t: DetectorTransition = stream.deviation.processPoint(dist.minDistanceMeters, fix.accuracyM ?? 5);

    if (t.escalated || t.deescalated) {
      roomManager.broadcastToRoom(tripRoom, {
        v: 1, type: 'anomaly', tripId: trip.id, level: t.currentState.toLowerCase(),
        distanceM: dist.minDistanceMeters, consecutivePoints: t.consecutiveMild, timestamp: now,
      });
    }

    if (t.actionRequired === 'BROADCAST_WARNING' || t.actionRequired === 'ADMIN_ALERT') {
      const level: AnomalyLevel = t.actionRequired === 'ADMIN_ALERT' ? 'admin_alert' : 'warning';
      const anomalyId = await logAnomaly(trip.id, user.id, level, fix.lat, fix.lng, dist.minDistanceMeters, {
        consecutiveMild: t.consecutiveMild,
        consecutiveSevere: t.consecutiveSevere,
        nearestSegmentIndex: dist.nearestSegmentIndex,
      });
      if (level === 'admin_alert') {
        roomManager.broadcastToRoom(adminRoom, {
          v: 1, type: 'admin_alert', anomalyId, tripId: trip.id, userId: user.id, level,
          distanceM: dist.minDistanceMeters, lat: fix.lat, lng: fix.lng, timestamp: now,
        });
      }
    } else if (t.actionRequired === 'TRIGGER_AUTO_SOS') {
      await logAnomaly(trip.id, user.id, 'auto_sos', fix.lat, fix.lng, dist.minDistanceMeters, {
        consecutiveSevere: t.consecutiveSevere,
      });
      await sosService.triggerSos({
        tripId: trip.id,
        userId: user.id,
        companyId: trip.companyId ?? user.companyId,
        trigger: 'auto_anomaly',
        lat: fix.lat,
        lng: fix.lng,
        note: `Automatic SOS: vehicle ${Math.round(dist.minDistanceMeters)} m off the planned corridor for ${t.consecutiveSevere} consecutive fixes`,
      });
    }
  }

  // ---- 2. Stall & trip-end ----
  const events: MovementEvent[] = stream.movement.process({
    lat: fix.lat,
    lng: fix.lng,
    speedMps: fix.speedMps,
    recordedAtMs: Date.parse(fix.recordedAt),
  });

  for (const ev of events) {
    if (ev.type === 'stall') {
      const anomalyId = await logAnomaly(trip.id, user.id, 'stall', ev.lat, ev.lng, null, {
        stationarySec: Math.round(ev.durationSec),
      });
      const msg = { v: 1, type: 'anomaly', anomalyId, tripId: trip.id, level: 'stall',
        stationarySec: Math.round(ev.durationSec), lat: ev.lat, lng: ev.lng, timestamp: now };
      roomManager.broadcastToRoom(tripRoom, msg);
      roomManager.broadcastToRoom(adminRoom, { ...msg, type: 'admin_alert', userId: user.id });
    } else if (ev.type === 'stall_cleared') {
      roomManager.broadcastToRoom(tripRoom, {
        v: 1, type: 'anomaly', tripId: trip.id, level: 'stall_cleared',
        stationarySec: Math.round(ev.durationSec), timestamp: now,
      });
    } else if (ev.type === 'trip_end') {
      await logAnomaly(trip.id, user.id, 'trip_end', fix.lat, fix.lng, ev.distanceToTerminusM, {
        dwellSec: Math.round(ev.dwellSec),
      });
      await markTripCompleted(trip.id);
      trip.status = 'completed';
      const msg = { v: 1, type: 'trip_end', tripId: trip.id, distanceToTerminusM: ev.distanceToTerminusM, timestamp: now };
      roomManager.broadcastToRoom(tripRoom, msg);
      roomManager.broadcastToRoom(adminRoom, msg);
      resetTripStreams(trip.id);
    }
  }
}
