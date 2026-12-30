import { WebSocket } from 'ws';
import { ConnectedSocket, roomManager } from './rooms';
import { ingest } from './gpsIngestion';
import { pool } from '../db/pool';
import { sosService } from '../services/sosService';
import { JoinMessageSchema, LocationMessageSchema, SosMessageSchema, TripStatusMessageSchema } from '../types';

export async function loadRouteBoundary(tripId: number): Promise<[number, number][]> {
  const { rows } = await pool.query(
    'SELECT ST_AsGeoJSON(geom)::jsonb AS line FROM safety.route_boundaries WHERE trip_id=$1',
    [tripId]
  );
  return rows[0]?.line?.coordinates ?? [];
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

  {
    const statusRes = await pool.query(
      `SELECT COALESCE(st.status, ct.status) AS status FROM core.trips ct
       LEFT JOIN booking.shuttle_trips st ON ct.kind='shuttle' AND st.id=ct.shuttle_trip_id
       WHERE ct.id=$1`,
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
  }

  return { tripStatus, lastLocation };
}

export async function handleWebSocketMessage(ws: ConnectedSocket, data: Buffer | string) {
  function send(message: object) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, ...message }));
  }
  const error = (code: string) => send({ type: 'error', code });
  let parsed;
  try {
    parsed = JSON.parse(data.toString());
  } catch {
    return error('INVALID_JSON');
  }
  if (parsed?.type === 'ping') return send({ type: 'pong', timestamp: new Date() });
  if (parsed?.simulated || parsed?.demo || parsed?.source === 'simulation') return error('DEMO_DISABLED');
  const user = ws.user;
  // Resolve the trip role before payload validation, including employee carpool hosts.
  if (parsed?.type === 'location' && user.role !== 'driver' && user.role !== 'admin') {
    try {
      const tripId = Number(parsed.tripId);
      if (!Number.isSafeInteger(tripId) || tripId <= 0 ||
          !(await roomManager.authorizeTripJoin(tripId, user, true))) return error('FORBIDDEN');
    } catch { return error('PERSISTENCE_UNAVAILABLE'); }
  }
  const message = JoinMessageSchema.or(LocationMessageSchema).or(SosMessageSchema).or(TripStatusMessageSchema).safeParse(parsed);
  if (!message.success) return error('INVALID_PAYLOAD');
  const fix = message.data;
  const { tripId } = fix;
  const room = 'trip:' + tripId;
  try {
    if (fix.type !== 'join' && !ws.rooms.has(room)) return error('NOT_IN_ROOM');
    if (!(await roomManager.authorizeTripJoin(tripId, user, fix.type === 'location' || fix.type === 'trip_status'))) {
      ws.close(4403, 'Forbidden');
      return;
    }
    if (fix.type === 'join') {
      const [boundary, latest] = await Promise.all([loadRouteBoundary(tripId), loadLatestTripTelemetry(tripId)]);
      const corridor = boundary.map(([lng, lat]) => ({ lat, lng }));
      const role = await roomManager.resolveTripRole(tripId, user);
      if (!role) { ws.close(4403, 'Forbidden'); return; }
      if (latest.lastLocation) roomManager.updateParticipantLocation(tripId, latest.lastLocation.userId, 'driver', latest.lastLocation);
      if (ws.readyState !== WebSocket.OPEN) return;
      roomManager.joinRoom(room, ws);
      return send({
        type: 'joined',
        tripId,
        userId: user.id,
        role,
        tripStatus: latest.tripStatus,
        participants: roomManager.getTripParticipants(tripId),
        corridor,
      });
    }
    if (fix.type === 'trip_status') {
      const latest = await loadLatestTripTelemetry(tripId);
      if (latest.tripStatus !== fix.status) return error('INVALID_STATUS');
      roomManager.broadcastToRoom(room, { v: 1, type: 'trip_status', tripId, status: latest.tripStatus,
        updatedBy: user.id, timestamp: new Date().toISOString() });
      return;
    }
    if (fix.type === 'location') return await ingest(user, fix, user.role === 'admin' ? 'admin' : 'driver');
    const event = await sosService.triggerSos({
      ...fix,
      userId: user.id,
      companyId: user.companyId,
      trigger: 'manual',
    });
    send({ type: 'sos_receipt', eventId: event.id, status: event.status, tripId });
  } catch {
    error('PERSISTENCE_UNAVAILABLE');
  }
}
