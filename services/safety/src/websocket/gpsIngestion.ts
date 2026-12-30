import { z } from 'zod';
import { transaction } from '../db/transaction';
import { DEFAULT_DETECTOR_CONFIG, TripDetectorStateMachine } from '../detector/escalationLadder';
import { pointToRouteDistanceMeters } from '../detector/routeDistance';
import { sosService } from '../services/sosService';
import { AuthUser, LocationMessageSchema } from '../types';
import { roomManager } from './rooms';

const MAX_AGE_MS = 120000;
const CLOCK_SKEW_MS = 10000;
type Fix = z.infer<typeof LocationMessageSchema>;

export async function ingest(user: AuthUser, fix: Fix, telemetryRole: string = user.role) {
  const { tripId, lat, lng, accuracy, speed, heading, recordedAt } = fix;
  const age = Date.now() - Date.parse(recordedAt);
  if (
    !Number.isFinite(age) ||
    age > MAX_AGE_MS ||
    age < -CLOCK_SKEW_MS ||
    accuracy > DEFAULT_DETECTOR_CONFIG.maxAccuracyMeters
  )
    return;
  const { id: userId, companyId } = user;
  const role = telemetryRole;
  const result = await transaction(async (db) => {
    // Acquire before reading the watermark. A competing connection must see our commit.
    const trip = await db.query(
      "SELECT id FROM core.trips WHERE id=$1 AND company_id=$2 AND status NOT IN ('completed','cancelled') FOR UPDATE",
      [tripId, companyId]
    );
    if (!trip.rowCount) return;
    const inserted = await db.query(
      `INSERT INTO safety.tracking_points
    (trip_id,user_id,geom,speed_mps,heading,accuracy_m,recorded_at)
    SELECT $1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326),$5,$6,$7,$8
    WHERE NOT EXISTS (SELECT FROM safety.tracking_points WHERE trip_id=$1 AND recorded_at >= $8)`,
      [tripId, userId, lng, lat, speed, heading, accuracy, recordedAt]
    );
    if (!inserted.rowCount) return;
    const {
      rows: [route],
    } = await db.query(
      `SELECT ST_AsGeoJSON(geom)::jsonb AS line,detector_state
     FROM safety.route_boundaries WHERE trip_id=$1 FOR UPDATE`,
      [tripId]
    );
    if (!(route?.line?.coordinates?.length >= 2)) return { distanceM: null };
    const { minDistanceMeters: distanceM } = pointToRouteDistanceMeters(fix, route.line.coordinates);
    const detector = new TripDetectorStateMachine();
    const state = route.detector_state;
    if (state) {
      detector.currentState = state.currentState;
      detector.consecutiveNormalCount = state.consecutiveNormal;
      detector.consecutiveMildCount = state.consecutiveMild;
      detector.consecutiveSevereCount = state.consecutiveSevere;
    }
    const transition = detector.processPoint(distanceM, accuracy);
    await db.query('UPDATE safety.route_boundaries SET detector_state=$2 WHERE trip_id=$1', [
      tripId,
      transition,
    ]);
    if (transition.previousState === transition.currentState) return { distanceM };
    const level = transition.currentState.toLowerCase();
    const incident =
      level === 'auto_sos'
        ? await sosService.record(db, {
            userId,
            tripId,
            companyId,
            lat,
            lng,
            trigger: 'auto_anomaly',
            note: `Vehicle ${Math.round(distanceM)} m off route after ${transition.consecutiveSevere} severe fixes`,
          })
        : undefined;
    const {
      rows: [log],
    } = await db.query(
      `INSERT INTO safety.anomaly_log(trip_id,user_id,level,distance_m,geom,details)
     VALUES ($1,$2,$3,$4,ST_SetSRID(ST_MakePoint($5,$6),4326),$7) RETURNING id,created_at`,
      [
        tripId,
        userId,
        level,
        distanceM,
        lng,
        lat,
        { ...transition, accuracy, recordedAt, eventId: incident?.event.id },
      ]
    );
    return {
      distanceM,
      incident,
      alert: {
        v: 1,
        tripId,
        userId,
        level,
        distanceM,
        lat,
        lng,
        anomalyId: Number(log.id),
        consecutivePoints: transition.consecutiveMild,
        eventId: incident?.event.id,
        timestamp: log.created_at,
      },
    };
  });
  if (!result) return;
  const room = 'trip:' + tripId,
    admins = 'company-admins:' + companyId;
  roomManager.updateParticipantLocation(tripId, userId, role, fix);
  const position = { ...fix, userId, role, distanceMeters: result.distanceM };
  roomManager.broadcastToRoom(room, position);
  roomManager.broadcastToRoom(admins, position);
  if (result.alert) {
    roomManager.broadcastToRoom(room, { ...result.alert, type: 'deviation' });
    roomManager.broadcastToRoom(admins, { ...result.alert, type: 'admin_alert' });
  }
  if (result.incident?.created) sosService.publish(result.incident.event);
}
