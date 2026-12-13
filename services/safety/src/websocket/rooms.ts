import { WebSocket } from 'ws';
import { AuthUser, ParticipantState } from '../types';

export interface ConnectedSocket extends WebSocket {
  isAlive: boolean;
  user: AuthUser;
  rooms: Set<string>;
  messageCount: number;
  lastMessageReset: number;
}

export class RoomManager {
  private rooms: Map<string, Set<ConnectedSocket>> = new Map();
  private tripParticipantsCache: Map<number, ParticipantState[]> = new Map();

  public joinRoom(roomName: string, socket: ConnectedSocket): void {
    if (!this.rooms.has(roomName)) {
      this.rooms.set(roomName, new Set());
    }
    this.rooms.get(roomName)!.add(socket);
    socket.rooms.add(roomName);
  }

  public leaveRoom(roomName: string, socket: ConnectedSocket): void {
    const roomSockets = this.rooms.get(roomName);
    if (roomSockets) {
      roomSockets.delete(socket);
      if (roomSockets.size === 0) {
        this.rooms.delete(roomName);
      }
    }
    socket.rooms.delete(roomName);
  }

  public removeSocketFromAllRooms(socket: ConnectedSocket): void {
    for (const roomName of socket.rooms) {
      this.leaveRoom(roomName, socket);
    }
    socket.rooms.clear();
  }

  public getRoomSockets(roomName: string): ConnectedSocket[] {
    const sockets = this.rooms.get(roomName);
    return sockets ? Array.from(sockets) : [];
  }

  public broadcastToRoom(roomName: string, message: any, excludeSocket?: WebSocket): void {
    const sockets = this.rooms.get(roomName);
    if (!sockets) return;
    const data = JSON.stringify(message);
    for (const client of sockets) {
      if (client !== excludeSocket && client.readyState === WebSocket.OPEN) {
        client.send(data);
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
