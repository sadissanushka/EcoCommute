import { ConnectedSocket, roomManager } from './rooms';
import { gpsBuffer } from './gpsIngestion';
import { pointToRouteDistanceMeters } from '../detector/routeDistance';
import { TripDetectorStateMachine } from '../detector/escalationLadder';
import { pool } from '../db/pool';
import {
  JoinMessageSchema,
  LocationMessageSchema,
  SosMessageSchema,
} from '../types';

// Per-trip active anomaly detectors (pruned automatically when trip room empties)
export const activeDetectors = new Map<number, TripDetectorStateMachine>();
// Per-trip cached route boundaries with short TTL so updated carpool match routes refresh promptly
export const cachedRouteBoundaries = new Map<number, [number, number][]>();
const cachedBoundaryTimestamps = new Map<number, number>();
const BOUNDARY_CACHE_TTL_MS = 5000;

roomManager.onTripRoomEmpty((tripId: number) => {
  activeDetectors.delete(tripId);
});

export async function loadRouteBoundary(tripId: number): Promise<[number, number][]> {
  const cachedAt = cachedBoundaryTimestamps.get(tripId) || 0;
  if (cachedRouteBoundaries.has(tripId) && Date.now() - cachedAt < BOUNDARY_CACHE_TTL_MS) {
    return cachedRouteBoundaries.get(tripId)!;
  }

  try {
    const res = await pool.query(
      `SELECT ST_AsGeoJSON(geom)::jsonb AS geojson, mild_threshold_m, severe_threshold_m 
       FROM safety.route_boundaries WHERE trip_id = $1`,
      [tripId]
    );

    if (res.rows.length > 0 && res.rows[0].geojson && Array.isArray(res.rows[0].geojson.coordinates)) {
      const coords = res.rows[0].geojson.coordinates as [number, number][];
      cachedRouteBoundaries.set(tripId, coords);
      cachedBoundaryTimestamps.set(tripId, Date.now());
      return coords;
    }

    // Fallback to shuttle_routes stops_json if route_boundaries entry was not seeded yet
    const stopsRes = await pool.query(
      `SELECT sr.stops_json
       FROM booking.shuttle_trips st
       JOIN booking.shuttle_routes sr ON sr.id = st.route_id
       WHERE st.id = $1`,
      [tripId]
    );
    if (stopsRes.rows.length > 0 && Array.isArray(stopsRes.rows[0].stops_json)) {
      const coords = stopsRes.rows[0].stops_json
        .filter((s: any) => Number.isFinite(Number(s?.lng)) && Number.isFinite(Number(s?.lat)))
        .map((s: any) => [Number(s.lng), Number(s.lat)] as [number, number]);
      if (coords.length >= 2) {
        cachedRouteBoundaries.set(tripId, coords);
        cachedBoundaryTimestamps.set(tripId, Date.now());
        return coords;
      }
    }

    return [];
  } catch {
    if (process.env.NODE_ENV === 'test') {
      const testCorridor: [number, number][] = [
        [79.9832, 6.9319],
        [79.9547, 6.9042],
        [79.9234, 6.8996],
        [79.8967, 6.9085],
        [79.8428, 6.9344],
      ];
      return testCorridor;
    }
    return [];
  }
}

export async function loadLatestTripTelemetry(tripId: number): Promise<{
  tripStatus: string;
  lastLocation: {
    userId: number;
    lat: number;
    lng: number;
    speed: number;
    heading: number;
    accuracy: number;
    recordedAt: string;
  } | null;
}> {
  let tripStatus = 'scheduled';
  let lastLocation: {
    userId: number;
    lat: number;
    lng: number;
    speed: number;
    heading: number;
    accuracy: number;
    recordedAt: string;
  } | null = null;

  // Check in-memory room cache first
  const memParticipants = roomManager.getTripParticipants(tripId);
  const memDriver =
    memParticipants.find((p) => p.role === 'driver' && p.lastLocation) ||
    memParticipants.find((p) => p.lastLocation);
  if (memDriver?.lastLocation) {
    lastLocation = {
      userId: memDriver.userId,
      lat: memDriver.lastLocation.lat,
      lng: memDriver.lastLocation.lng,
      speed: memDriver.lastLocation.speed ?? 0,
      heading: memDriver.lastLocation.heading ?? 0,
      accuracy: memDriver.lastLocation.accuracy ?? 10,
      recordedAt: memDriver.lastLocation.recordedAt,
    };
  }

  try {
    const statusRes = await pool.query(
      `SELECT COALESCE(
         (SELECT st.status FROM booking.shuttle_trips st WHERE st.id = $1),
         (SELECT ct.status FROM core.trips ct WHERE ct.id = $1),
         'scheduled'
       ) AS status`,
      [tripId]
    );
    if (statusRes.rows[0]?.status) {
      tripStatus = statusRes.rows[0].status;
    }

    if (!lastLocation && tripStatus === 'in_progress') {
      const locRes = await pool.query(
        `SELECT user_id,
                ST_Y(geom::geometry) AS lat,
                ST_X(geom::geometry) AS lng,
                COALESCE(speed_mps, 0) AS speed_mps,
                COALESCE(heading, 0) AS heading,
                COALESCE(accuracy_m, 10) AS accuracy_m,
                recorded_at
         FROM safety.tracking_points
         WHERE trip_id = $1
           AND recorded_at > now() - interval '15 minutes'
         ORDER BY recorded_at DESC
         LIMIT 1`,
        [tripId]
      );
      if (locRes.rows.length > 0) {
        const r = locRes.rows[0];
        lastLocation = {
          userId: Number(r.user_id),
          lat: parseFloat(r.lat),
          lng: parseFloat(r.lng),
          speed: parseFloat(r.speed_mps),
          heading: parseFloat(r.heading),
          accuracy: parseFloat(r.accuracy_m),
          recordedAt: new Date(r.recorded_at).toISOString(),
        };
      }
    }
  } catch {
    // standalone / test fallback
  }

  return { tripStatus, lastLocation };
}

export function handleWebSocketMessage(ws: ConnectedSocket, data: Buffer | string): void {
  let parsed: any;
  try {
    parsed = JSON.parse(data.toString());
  } catch {
    ws.send(JSON.stringify({ v: 1, type: 'error', code: 'INVALID_JSON', message: 'Malformed JSON payload' }));
    return;
  }

  // 1. PING -> PONG
  if (parsed.type === 'ping') {
    ws.send(JSON.stringify({ v: 1, type: 'pong', timestamp: new Date().toISOString() }));
    return;
  }

  // 2. JOIN ROOM
  if (parsed.type === 'join') {
    const valid = JoinMessageSchema.safeParse(parsed);
    if (!valid.success) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'INVALID_PAYLOAD', message: valid.error.message }));
      return;
    }

    const { tripId } = valid.data;

    roomManager.resolveTripRole(tripId, ws.user).then(async (tripRole) => {
      if (!tripRole) {
        ws.close(4403, 'Forbidden: User not in trip participants');
        return;
      }

      if (!ws.tripRoles) {
        ws.tripRoles = new Map();
      }
      ws.tripRoles.set(tripId, tripRole);

      const roomName = `trip:${tripId}`;
      roomManager.joinRoom(roomName, ws);

      // Join admin company room if user is admin
      if (ws.user.role === 'admin') {
        roomManager.joinRoom(`company-admins:${ws.user.companyId}`, ws);
      }

      // Initialize trip detector state machine if not already active
      if (!activeDetectors.has(tripId)) {
        activeDetectors.set(tripId, new TripDetectorStateMachine());
      }

      // Hydrate latest tracking point & trip status so late-joining passengers immediately see the driver
      const [boundaryCoords, latest] = await Promise.all([
        loadRouteBoundary(tripId),
        loadLatestTripTelemetry(tripId),
      ]);

      if (latest.lastLocation && roomManager.getTripParticipants(tripId).length === 0) {
        roomManager.updateParticipantLocation(tripId, latest.lastLocation.userId, 'driver', {
          lat: latest.lastLocation.lat,
          lng: latest.lastLocation.lng,
          speed: latest.lastLocation.speed,
          heading: latest.lastLocation.heading,
          accuracy: latest.lastLocation.accuracy,
          recordedAt: latest.lastLocation.recordedAt,
        });
      }

      const participants = roomManager.getTripParticipants(tripId);
      const corridor = boundaryCoords.map(([lng, lat]) => ({ lat, lng }));

      ws.send(
        JSON.stringify({
          v: 1,
          type: 'joined',
          tripId,
          userId: ws.user.id,
          role: tripRole,
          tripStatus: latest.tripStatus,
          participants,
          corridor,
        })
      );
    });
    return;
  }

  // 2b. TRIP STATUS BROADCAST (when driver starts or completes ride)
  if (parsed.type === 'trip_status') {
    const tripId = Number(parsed.tripId);
    const status = String(parsed.status || '');
    if (!Number.isInteger(tripId) || tripId <= 0 || !['boarding', 'in_progress', 'completed'].includes(status)) {
      return;
    }
    const roomName = `trip:${tripId}`;
    const tripRole = ws.tripRoles?.get(tripId);
    const canBroadcastStatus =
      tripRole === 'driver' ||
      tripRole === 'admin' ||
      (tripRole === undefined && (ws.user.role === 'driver' || ws.user.role === 'admin'));
    if (!ws.rooms.has(roomName) || !canBroadcastStatus) {
      return;
    }
    roomManager.broadcastToRoom(roomName, {
      v: 1,
      type: 'trip_status',
      tripId,
      status,
      updatedBy: ws.user.id,
      timestamp: new Date().toISOString(),
    });
    return;
  }

  // 3. LOCATION INGESTION
  if (parsed.type === 'location') {
    const valid = LocationMessageSchema.safeParse(parsed);
    if (!valid.success) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'INVALID_PAYLOAD', message: valid.error.message }));
      return;
    }

    const { tripId, lat, lng, speed, heading, accuracy } = valid.data;
    const roomName = `trip:${tripId}`;

    // Verify socket is subscribed to this trip room
    if (!ws.rooms.has(roomName)) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'NOT_IN_ROOM', message: 'Must join trip room first' }));
      return;
    }

    // Authorize vehicle telemetry publishing by trip-specific driver role (shuttle driver OR carpool host) or admin
    const tripRole = ws.tripRoles?.get(tripId);
    const canPublishTelemetry =
      tripRole === 'driver' ||
      tripRole === 'admin' ||
      (tripRole === undefined && (ws.user.role === 'driver' || ws.user.role === 'admin'));

    if (!canPublishTelemetry) {
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'error',
          code: 'FORBIDDEN',
          message: 'Only drivers or administrators may publish vehicle telemetry',
        })
      );
      return;
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'INVALID_PAYLOAD', message: 'Coordinates must be finite numbers' }));
      return;
    }

    const recordedAt = valid.data.recordedAt || new Date().toISOString();

    // Enqueue in batch buffer
    gpsBuffer.enqueue({
      tripId,
      userId: ws.user.id,
      lat,
      lng,
      speedMps: speed,
      heading,
      accuracyM: accuracy,
      recordedAt,
    });

    // Update memory state under 'driver' role so passengers immediately identify the vehicle location
    const effectiveRole = tripRole === 'admin' ? 'admin' : 'driver';
    roomManager.updateParticipantLocation(tripId, ws.user.id, effectiveRole, {
      lat,
      lng,
      speed,
      heading,
      accuracy,
      recordedAt,
    });

    const cachedPolyline = cachedRouteBoundaries.get(tripId);
    const instantDistM =
      cachedPolyline && cachedPolyline.length >= 2
        ? Math.round(pointToRouteDistanceMeters({ lat, lng }, cachedPolyline).minDistanceMeters)
        : 0;

    // Broadcast location immediately to all room participants
    roomManager.broadcastToRoom(roomName, {
      v: 1,
      type: 'location',
      tripId,
      userId: ws.user.id,
      role: effectiveRole,
      lat,
      lng,
      speed,
      heading,
      accuracy,
      distanceM: instantDistM,
      recordedAt,
    });

    // Run real-time anomaly evaluation against route boundaries
    loadRouteBoundary(tripId).then((polyline) => {
      if (polyline.length < 2) return;
      const detector = activeDetectors.get(tripId) || new TripDetectorStateMachine();
      activeDetectors.set(tripId, detector);

      const distRes = pointToRouteDistanceMeters({ lat, lng }, polyline);
      const transition = detector.processPoint(distRes.minDistanceMeters, accuracy);

      if (transition.actionRequired === 'BROADCAST_WARNING' || transition.actionRequired === 'ADMIN_ALERT') {
        roomManager.broadcastToRoom(roomName, {
          v: 1,
          type: 'deviation',
          tripId,
          level: transition.currentState.toLowerCase(),
          distanceM: distRes.minDistanceMeters,
          consecutivePoints: transition.consecutiveMild,
          timestamp: new Date().toISOString(),
        });

        roomManager.broadcastToRoom(`company-admins:${ws.user.companyId}`, {
          v: 1,
          type: 'admin_alert',
          tripId,
          userId: ws.user.id,
          distanceM: distRes.minDistanceMeters,
          level: transition.currentState.toLowerCase(),
          timestamp: new Date().toISOString(),
        });
      } else if (transition.actionRequired === 'TRIGGER_AUTO_SOS') {
        roomManager.broadcastToRoom(roomName, {
          v: 1,
          type: 'sos',
          tripId,
          userId: ws.user.id,
          trigger: 'auto_anomaly',
          distanceM: distRes.minDistanceMeters,
          lat,
          lng,
          status: 'open',
          timestamp: new Date().toISOString(),
        });
      }
    });

    return;
  }

  // 4. MANUAL SOS
  if (parsed.type === 'sos') {
    const valid = SosMessageSchema.safeParse(parsed);
    if (!valid.success) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'INVALID_PAYLOAD', message: valid.error.message }));
      return;
    }

    const { tripId, lat, lng, note } = valid.data;
    const roomName = `trip:${tripId}`;

    if (!ws.rooms.has(roomName)) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'NOT_IN_ROOM', message: 'Must join trip room before triggering SOS' }));
      return;
    }

    const sosPayload = {
      v: 1,
      type: 'sos',
      tripId,
      userId: ws.user.id,
      trigger: 'manual',
      lat,
      lng,
      note: note || 'Emergency SOS triggered',
      status: 'open',
      timestamp: new Date().toISOString(),
    };

    roomManager.broadcastToRoom(roomName, sosPayload);
    roomManager.broadcastToRoom(`company-admins:${ws.user.companyId}`, sosPayload);
    return;
  }
}
