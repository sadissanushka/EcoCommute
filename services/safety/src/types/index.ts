import { z } from 'zod';

export type UserRole = 'employee' | 'driver' | 'admin' | 'policymaker';
export type AnomalyLevel =
  | 'warning' | 'admin_alert' | 'auto_sos' | 'stall' | 'trip_end'
  | 'signal_lost' | 'signal_restored' | 'overdue';
export type SosTrigger = 'manual' | 'auto_anomaly';
export type SosStatus = 'open' | 'acknowledged' | 'resolved';

export interface AuthUser {
  id: number;
  email: string;
  role: UserRole;
  companyId: number;
}

export interface WsTicket {
  ticket: string;
  user: AuthUser;
  expiresAt: number; // Unix timestamp ms
}

// ---- Client -> Server WebSocket messages (protocol v1) ----

const id = z.number().int().positive();

/** Join a trip room by core trip id, or by booking shuttle trip id (mirrored into core.trips). */
export const JoinMessageSchema = z
  .object({
    v: z.literal(1),
    type: z.literal('join'),
    tripId: id.optional(),
    shuttleTripId: id.optional(),
  })
  .refine((m) => (m.tripId === undefined) !== (m.shuttleTripId === undefined), {
    message: 'Provide exactly one of tripId or shuttleTripId',
  });

export const LocationMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('location'),
  tripId: id,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed: z.number().min(0).optional(),
  heading: z.number().min(0).max(360).optional(),
  accuracy: z.number().min(0).optional(),
  recordedAt: z.string().datetime().optional(),
});

export const SosMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('sos'),
  tripId: id,
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  note: z.string().max(500).optional(),
});

export const LeaveMessageSchema = z.object({ v: z.literal(1), type: z.literal('leave'), tripId: id });
export const AdminSubscribeSchema = z.object({ v: z.literal(1), type: z.literal('subscribe_admin') });

export interface ParticipantState {
  userId: number;
  role: string;
  lastLocation?: {
    lat: number;
    lng: number;
    speed?: number;
    heading?: number;
    accuracy?: number;
    recordedAt: string;
  };
}
