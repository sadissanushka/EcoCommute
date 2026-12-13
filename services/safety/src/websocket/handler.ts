import { ConnectedSocket, roomManager } from './rooms';
import { gpsBuffer } from './gpsIngestion';
import {
  AdminSubscribeSchema,
  JoinMessageSchema,
  LeaveMessageSchema,
  LocationMessageSchema,
  SosMessageSchema,
} from '../types';
import { CoreTrip, canAccessTrip, getTrip, resolveShuttleTrip } from '../services/tripRegistry';
import { getCorridor } from '../services/corridorService';
import { processFix } from '../services/anomalyService';
import { sosService } from '../services/sosService';
import { onTrackedFix } from '../services/tripNotifier';

/** Trips a socket has been authorised for, kept on the socket so later messages skip the DB. */
const authorisedTrips = new WeakMap<ConnectedSocket, Map<number, CoreTrip>>();

/** Per (trip,user) promise chain so fixes are evaluated strictly in arrival order. */
const fixChains = new Map<string, Promise<void>>();

function send(ws: ConnectedSocket, payload: Record<string, unknown>) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ v: 1, ...payload }));
}

function sendError(ws: ConnectedSocket, code: string, message: string) {
  send(ws, { type: 'error', code, message });
}

function tripFor(ws: ConnectedSocket, tripId: number): CoreTrip | undefined {
  return authorisedTrips.get(ws)?.get(tripId);
}

async function handleJoin(ws: ConnectedSocket, raw: unknown) {
  const parsed = JoinMessageSchema.safeParse(raw);
  if (!parsed.success) return sendError(ws, 'INVALID_PAYLOAD', parsed.error.issues[0].message);

  const trip = parsed.data.shuttleTripId
    ? await resolveShuttleTrip(parsed.data.shuttleTripId)
    : await getTrip(parsed.data.tripId!);
  if (!trip) return sendError(ws, 'TRIP_NOT_FOUND', 'Trip does not exist');

  if (!(await canAccessTrip(trip, ws.user))) {
    ws.close(4403, 'Forbidden: not a participant of this trip');
    return;
  }

  if (!authorisedTrips.has(ws)) authorisedTrips.set(ws, new Map());
  authorisedTrips.get(ws)!.set(trip.id, trip);
  roomManager.joinRoom(`trip:${trip.id}`, ws);

  const corridor = await getCorridor(trip.id);
  send(ws, {
    type: 'joined',
    tripId: trip.id,
    shuttleTripId: trip.shuttleTripId,
    tripStatus: trip.status,
    userId: ws.user.id,
    role: ws.user.role,
    isDriver: trip.driverUserId === ws.user.id,
    participants: roomManager.getTripParticipants(trip.id),
    corridor: corridor ? corridor.coordinates.map(([lng, lat]) => ({ lat, lng })) : null,
    corridorStatus: corridor ? 'published' : 'unpublished',
    thresholds: corridor ? { mildM: corridor.mildThresholdM, severeM: corridor.severeThresholdM } : null,
  });
}

function handleLocation(ws: ConnectedSocket, raw: unknown) {
  const parsed = LocationMessageSchema.safeParse(raw);
  if (!parsed.success) return sendError(ws, 'INVALID_PAYLOAD', parsed.error.issues[0].message);

  const { tripId, lat, lng, speed, heading, accuracy } = parsed.data;
  const trip = tripFor(ws, tripId);
  if (!trip) return sendError(ws, 'NOT_IN_ROOM', 'Join the trip room before sending locations');
  if (trip.status === 'completed') return sendError(ws, 'TRIP_COMPLETED', 'Trip has ended');

  const recordedAt = parsed.data.recordedAt || new Date().toISOString();
  const accepted = gpsBuffer.enqueue({
    tripId, userId: ws.user.id, lat, lng, speedMps: speed, heading, accuracyM: accuracy, recordedAt,
  });
  if (!accepted) return sendError(ws, 'LOW_ACCURACY', 'Fix discarded: accuracy worse than 100 m');
  onTrackedFix(trip, ws.user); // opt-in "trip started" email to the emergency contact, once per trip

  roomManager.updateParticipantLocation(tripId, ws.user.id, ws.user.role, {
    lat, lng, speed, heading, accuracy, recordedAt,
  });
  roomManager.broadcastToRoom(`trip:${tripId}`, {
    v: 1, type: 'location', tripId, userId: ws.user.id, role: ws.user.role,
    isDriver: trip.driverUserId === ws.user.id, lat, lng, speed, heading, accuracy, recordedAt,
  });

  const k = `${tripId}:${ws.user.id}`;
  const next = (fixChains.get(k) || Promise.resolve())
    .then(() => processFix(trip, ws.user, { lat, lng, speedMps: speed, accuracyM: accuracy, recordedAt }))
    .catch((err) => console.error(`[Detector] trip ${tripId} user ${ws.user.id}:`, err.message));
  fixChains.set(k, next);
  next.then(() => {
    if (fixChains.get(k) === next) fixChains.delete(k);
  });
}

async function handleSos(ws: ConnectedSocket, raw: unknown) {
  const parsed = SosMessageSchema.safeParse(raw);
  if (!parsed.success) return sendError(ws, 'INVALID_PAYLOAD', parsed.error.issues[0].message);
  const { tripId, lat, lng, note } = parsed.data;
  const trip = tripFor(ws, tripId);
  if (!trip) return sendError(ws, 'NOT_IN_ROOM', 'Join the trip room before raising an SOS on it');

  const { event, created } = await sosService.triggerSos({
    tripId, userId: ws.user.id, companyId: trip.companyId ?? ws.user.companyId, trigger: 'manual', lat, lng, note,
  });
  send(ws, { type: 'sos_ack', eventId: event.id, status: event.status, created });
}

export function handleWebSocketMessage(ws: ConnectedSocket, data: Buffer | string): void {
  let msg: any;
  try {
    msg = JSON.parse(data.toString());
  } catch {
    return sendError(ws, 'INVALID_JSON', 'Malformed JSON payload');
  }

  const fail = (err: Error) => {
    console.error(`[WebSocket] ${msg?.type} failed:`, err.message);
    sendError(ws, 'SERVER_ERROR', 'Request could not be processed');
  };

  switch (msg?.type) {
    case 'ping':
      return send(ws, { type: 'pong', timestamp: new Date().toISOString() });
    case 'join':
      handleJoin(ws, msg).catch(fail);
      return;
    case 'leave': {
      const p = LeaveMessageSchema.safeParse(msg);
      if (!p.success) return sendError(ws, 'INVALID_PAYLOAD', p.error.issues[0].message);
      roomManager.leaveRoom(`trip:${p.data.tripId}`, ws);
      authorisedTrips.get(ws)?.delete(p.data.tripId);
      return send(ws, { type: 'left', tripId: p.data.tripId });
    }
    case 'subscribe_admin': {
      if (!AdminSubscribeSchema.safeParse(msg).success) return sendError(ws, 'INVALID_PAYLOAD', 'Bad subscribe_admin');
      if (ws.user.role !== 'admin') return sendError(ws, 'FORBIDDEN', 'Admin role required');
      roomManager.joinRoom(`company-admins:${ws.user.companyId}`, ws);
      return send(ws, { type: 'admin_subscribed', companyId: ws.user.companyId });
    }
    case 'location':
      return handleLocation(ws, msg);
    case 'sos':
      handleSos(ws, msg).catch(fail);
      return;
    default:
      return sendError(ws, 'UNKNOWN_TYPE', `Unsupported message type: ${msg?.type}`);
  }
}
