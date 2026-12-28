import { WebSocket } from 'ws';
import { ConnectedSocket, roomManager } from './rooms';
import { ingest } from './gpsIngestion';
import { pool } from '../db/pool';
import { sosService } from '../services/sosService';
import { JoinMessageSchema, LocationMessageSchema, SosMessageSchema } from '../types';

export async function loadRouteBoundary(tripId: number): Promise<[number, number][]> {
  const { rows } = await pool.query(
    'SELECT ST_AsGeoJSON(geom)::jsonb AS line FROM safety.route_boundaries WHERE trip_id=$1',
    [tripId]
  );
  return rows[0]?.line?.coordinates ?? [];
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
  if (parsed?.type === 'location' && user.role !== 'driver' && user.role !== 'admin')
    return error('FORBIDDEN');
  const message = JoinMessageSchema.or(LocationMessageSchema).or(SosMessageSchema).safeParse(parsed);
  if (!message.success) return error('INVALID_PAYLOAD');
  const fix = message.data;
  const { tripId } = fix;
  const room = 'trip:' + tripId;
  try {
    if (fix.type !== 'join' && !ws.rooms.has(room)) return error('NOT_IN_ROOM');
    if (!(await roomManager.authorizeTripJoin(tripId, user, fix.type === 'location'))) {
      ws.close(4403, 'Forbidden');
      return;
    }
    if (fix.type === 'join') {
      const corridor = (await loadRouteBoundary(tripId)).map(([lng, lat]) => ({ lat, lng }));
      if (ws.readyState !== WebSocket.OPEN) return;
      roomManager.joinRoom(room, ws);
      return send({
        type: 'joined',
        tripId,
        userId: user.id,
        role: user.role,
        participants: roomManager.getTripParticipants(tripId),
        corridor,
      });
    }
    if (fix.type === 'location') return await ingest(user, fix);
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
