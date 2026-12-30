import { currentAdmin } from '../routes/ticket';
import { WebSocket } from 'ws';
import { pool } from '../db/pool';

import { AuthUser, ParticipantState } from '../types';

export interface ConnectedSocket extends WebSocket {
  isAlive: boolean;
  user: AuthUser;
  rooms: Set<string>;
  messageCount: number;
  lastMessageReset: number;
}

export class RoomManager {
  private deliveries = new WeakMap<ConnectedSocket, Promise<void>>();
  private rooms: Map<string, Set<ConnectedSocket>> = new Map();
  private tripParticipantsCache: Map<number, ParticipantState[]> = new Map();

  /**
   * Authorizes a user to join a trip room.
   * User must be a participant in core.trip_participants OR role='admin' of the trip's company.
   */
  public async authorizeTripJoin(tripId: number, user: AuthUser, publish = false): Promise<boolean> {
    // Company admins are authorized for trips belonging to their company
    if (!user.companyId) return false;
    const result = await pool.query(
      `SELECT 1 FROM core.trips t
      JOIN core.users u ON u.id=$2 AND u.company_id=t.company_id AND u.corporate_verified
      WHERE t.id=$1 AND t.company_id=$3 AND u.role=$4 AND (
        u.role='admin' OR t.driver_user_id=u.id OR
        (NOT $5 AND EXISTS (SELECT FROM core.trip_participants WHERE trip_id=t.id AND user_id=u.id))
        OR (t.kind='shuttle' AND EXISTS (
          SELECT FROM booking.shuttle_trips st JOIN booking.shuttle_routes sr ON sr.id=st.route_id
          LEFT JOIN booking.drivers d ON d.id=st.driver_id
          WHERE st.id=t.shuttle_trip_id AND sr.company_id=t.company_id AND
          (d.user_id=u.id OR (NOT $5 AND EXISTS (SELECT FROM booking.bookings b
            WHERE b.trip_id=st.id AND b.user_id=u.id AND b.status IN ('confirmed','boarded'))))
        )))`,
      [tripId, user.id, user.companyId, user.role, publish]
    );
    return !!result.rowCount;
  }

  public async resolveTripRole(tripId: number, user: AuthUser): Promise<'driver' | 'admin' | 'rider' | null> {
    if (!(await this.authorizeTripJoin(tripId, user))) return null;
    if (user.role === 'admin') return 'admin';
    return (await this.authorizeTripJoin(tripId, user, true)) ? 'driver' : 'rider';
  }

  public joinRoom(roomName: string, socket: ConnectedSocket): void {
    if (!this.rooms.has(roomName)) {
      this.rooms.set(roomName, new Set());
    }
    this.rooms.get(roomName)!.add(socket);
    socket.rooms.add(roomName);
  }

  private emptyTripRoomListeners: Array<(tripId: number) => void> = [];

  public onTripRoomEmpty(cb: (tripId: number) => void): void {
    this.emptyTripRoomListeners.push(cb);
  }

  public leaveRoom(roomName: string, socket: ConnectedSocket): void {
    const roomSockets = this.rooms.get(roomName);
    if (roomSockets) {
      roomSockets.delete(socket);
      if (roomSockets.size === 0) {
        this.rooms.delete(roomName);
        if (roomName.startsWith('trip:')) {
          const tripId = parseInt(roomName.slice(5), 10);
          if (!isNaN(tripId)) {
            this.tripParticipantsCache.delete(tripId);
            for (const cb of this.emptyTripRoomListeners) {
              cb(tripId);
            }
          }
        }
      }
    }
    socket.rooms.delete(roomName);
  }

  public removeSocketFromAllRooms(socket: ConnectedSocket): void {
    for (const roomName of Array.from(socket.rooms)) {
      this.leaveRoom(roomName, socket);
    }
    socket.rooms.clear();
  }

  public getRoomSockets(roomName: string): ConnectedSocket[] {
    const sockets = this.rooms.get(roomName);
    return sockets ? Array.from(sockets) : [];
  }

  // A booking may be cancelled or an administrator reassigned while the socket stays open.
  private async deliver(client: ConnectedSocket, room: string, data: string) {
    try {
      const allowed = room.startsWith('trip:')
        ? await this.authorizeTripJoin(Number(room.slice(5)), client.user)
        : await currentAdmin(client.user);
      if (!allowed || (client.user.sessionExpires && client.user.sessionExpires <= Date.now())) {
        client.close(4403);
        return;
      }
      if (client.readyState === WebSocket.OPEN && client.rooms.has(room)) client.send(data);
    } catch {
      client.close(1011);
    }
  }

  public broadcastToRoom(roomName: string, message: unknown, excludeSocket?: WebSocket): void {
    const sockets = this.rooms.get(roomName);
    if (!sockets) return;
    const data = JSON.stringify(message);
    for (const client of sockets) {
      if (client !== excludeSocket && client.readyState === WebSocket.OPEN) {
        // Permission checks may finish out of order. Keep each client's event stream ordered.
        const previous = this.deliveries.get(client) ?? Promise.resolve();
        this.deliveries.set(
          client,
          previous.then(() => this.deliver(client, roomName, data))
        );
      }
    }
  }

  public updateParticipantLocation(
    tripId: number,
    userId: number,
    role: string,
    location: ParticipantState['lastLocation']
  ): void {
    if (!this.tripParticipantsCache.has(tripId)) {
      this.tripParticipantsCache.set(tripId, []);
    }
    const list = this.tripParticipantsCache.get(tripId)!;
    const existing = list.find((p) => p.userId === userId);
    if (existing) {
      existing.role = role;
      existing.lastLocation = location;
    } else {
      list.push({ userId, role, lastLocation: location });
    }
  }

  public getTripParticipants(tripId: number): ParticipantState[] {
    return this.tripParticipantsCache.get(tripId) || [];
  }
}

export const roomManager = new RoomManager();
