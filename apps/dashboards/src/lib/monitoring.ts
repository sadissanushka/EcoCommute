import { apiFetch } from './api';

export type Point = { lat: number; lng: number };
export type Incident = {
  key: string;
  id: number;
  trip_id: number | null;
  full_name: string | null;
  trigger: 'manual' | 'auto_anomaly' | 'deviation';
  level: 'sos' | 'warning' | 'admin_alert' | 'normal';
  status: 'open' | 'acknowledged' | 'resolved';
  distance_m: number | null;
  created_at: string;
  acknowledged_at: string | null;
  resolved_at: string | null;
  note: string | null;
  resolution_note: string | null;
  lat: number | null;
  lng: number | null;
  deviation_lat: number | null;
  deviation_lng: number | null;
};
export type Snapshot = {
  items: Incident[];
  summary: Record<'active' | 'pending' | 'warnings' | 'alerts' | 'today', number>;
};
export const monitor = {
  snapshot: (params: URLSearchParams) =>
    apiFetch<Snapshot>('/safety/admin/incidents?' + params, { cache: 'no-store' }),
  async context(trip: number) {
    const [route, latest] = await Promise.all([
      apiFetch<{ coordinates: Point[] }>('/safety/corridor/' + trip),
      apiFetch<{ location: Point | null }>('/safety/latest/' + trip),
    ]);
    return { route: route.coordinates, latest: latest.location };
  },
  change: (id: number, note?: string) =>
    apiFetch('/sos/' + id + (note ? '/resolve' : '/ack'), {
      method: 'POST',
      body: note ? JSON.stringify({ note }) : undefined,
    }),
  async connect() {
    const { ticket } = await apiFetch<{ ticket: string }>('/safety/ticket', { method: 'POST' });
    const url = new URL('/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (location.port === '3005') url.port = '14400';
    const endpoint = new URL(process.env.NEXT_PUBLIC_SAFETY_WS_URL || url.href);
    endpoint.searchParams.set('ticket', ticket);
    return new WebSocket(endpoint);
  },
};
