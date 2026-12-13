/**
 * Client for Module 4 (safety-service) used by the company admin Safety Center.
 * REST goes through the API gateway; live alerts use the safety WebSocket directly.
 */

export interface AdminSession {
  token: string;
  name: string;
  email: string;
  companyId: number;
}

export interface SosEvent {
  id: number;
  tripId: number | null;
  userId: number;
  userName?: string;
  trigger: 'manual' | 'auto_anomaly';
  lat: number | null;
  lng: number | null;
  status: 'open' | 'acknowledged' | 'resolved';
  createdAt: string;
  note: string | null;
}

export interface Anomaly {
  id: number;
  tripId: number;
  tripKind: 'carpool' | 'shuttle';
  shuttleTripId: number | null;
  userId: number | null;
  userName: string | null;
  level: 'warning' | 'admin_alert' | 'auto_sos' | 'stall' | 'trip_end' | 'signal_lost' | 'signal_restored' | 'overdue';
  distanceM: number | null;
  lat: number | null;
  lng: number | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface LiveTrip {
  tripId: number;
  kind: 'carpool' | 'shuttle';
  status: string;
  shuttleTripId: number | null;
  routeName: string | null;
  plateNo: string | null;
  driverName: string | null;
  plannedArrival: string | null;
  hasCorridor: boolean;
  position: {
    userId: number;
    name: string;
    lat: number;
    lng: number;
    speedMps: number | null;
    heading: number | null;
    recordedAt: string;
  };
  silentSec: number;
  stale: boolean;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export class NotFoundError extends Error {}

const SESSION_KEY = 'ec-safety-admin';

function gatewayUrl(): string {
  if (process.env.NEXT_PUBLIC_GATEWAY_URL) return process.env.NEXT_PUBLIC_GATEWAY_URL;
  return `${window.location.protocol}//${window.location.hostname}:18080`;
}

export function safetyWsUrl(): string {
  if (process.env.NEXT_PUBLIC_SAFETY_WS_URL) return process.env.NEXT_PUBLIC_SAFETY_WS_URL;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.hostname}:14400/ws`;
}

export class SessionExpiredError extends Error {}

export function loadSession(): AdminSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as AdminSession) : null;
  } catch {
    return null;
  }
}

export function clearSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* storage unavailable */
  }
}

async function call<T>(path: string, token: string | null, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${gatewayUrl()}${path}`, { ...init, headers });
  } catch {
    throw new Error('Cannot reach the API gateway');
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && token) throw new SessionExpiredError('Your session expired. Sign in again.');
  const message = body?.error?.message || body?.message || `Request failed (${res.status})`;
  if (res.status === 404) throw new NotFoundError(message);
  if (!res.ok) throw new Error(message);
  return body as T;
}

export async function signIn(email: string, password: string): Promise<AdminSession> {
  const res = await call<any>('/auth/login', null, { method: 'POST', body: JSON.stringify({ email, password }) });
  if (res.user?.role !== 'admin') throw new Error('The Safety Center is restricted to company administrators.');
  const session: AdminSession = {
    token: res.tokens.accessToken,
    name: res.user.fullName,
    email: res.user.email,
    companyId: res.user.companyId,
  };
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* storage unavailable: session lasts for this page view only */
  }
  return session;
}

export const safetyAdminApi = {
  activeSos: (token: string) => call<{ events: SosEvent[] }>('/safety/sos/active', token).then((r) => r.events),
  anomalies: (token: string, level?: string) =>
    call<{ anomalies: Anomaly[] }>(`/safety/anomalies?limit=100${level ? `&level=${level}` : ''}`, token).then(
      (r) => r.anomalies
    ),
  liveTrips: (token: string) => call<{ trips: LiveTrip[] }>('/safety/admin/live-trips', token).then((r) => r.trips),
  /** Planned corridor of a core trip; null when none has been published. */
  corridor: (token: string, tripId: number) =>
    call<{ coordinates: LatLng[] }>(`/safety/corridor/${tripId}`, token).then(
      (r) => r.coordinates,
      (err) => {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    ),
  acknowledge: (token: string, id: number) => call(`/safety/sos/${id}/ack`, token, { method: 'POST' }),
  resolve: (token: string, id: number, note: string) =>
    call(`/safety/sos/${id}/resolve`, token, { method: 'POST', body: JSON.stringify({ note }) }),
};
