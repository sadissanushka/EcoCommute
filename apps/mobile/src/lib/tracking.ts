/**
 * Pure helpers for live trip tracking (Module 4, docs/websocket-protocol-v1.md). Kept free of
 * React Native imports so they can be unit-tested in Node.
 */

export interface GpsFix {
  lat: number;
  lng: number;
  /** m/s, as reported by the device; omitted when unknown */
  speed?: number;
  /** degrees 0-360; omitted when unknown */
  heading?: number;
  /** metres */
  accuracy?: number;
  recordedAt: string;
}

/** Raw position as delivered by @react-native-community/geolocation (and the W3C API). */
export interface DevicePosition {
  coords: {
    latitude: number;
    longitude: number;
    accuracy: number | null;
    speed: number | null;
    heading: number | null;
  };
  timestamp: number;
}

/** Converts a device position into a fix, dropping values the device reports as unknown (-1/null/NaN). */
export function fixFromPosition(p: DevicePosition): GpsFix {
  const { latitude, longitude, accuracy, speed, heading } = p.coords;
  const fix: GpsFix = { lat: latitude, lng: longitude, recordedAt: new Date(p.timestamp).toISOString() };
  if (typeof speed === 'number' && Number.isFinite(speed) && speed >= 0) fix.speed = speed;
  if (typeof heading === 'number' && Number.isFinite(heading) && heading >= 0 && heading <= 360) fix.heading = heading;
  if (typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0) fix.accuracy = accuracy;
  return fix;
}

/** Protocol v1 "location" message for a core trip id. */
export function locationMessage(tripId: number, fix: GpsFix) {
  return { v: 1 as const, type: 'location' as const, tripId, ...fix };
}

/**
 * Protocol §5 reconnect backoff: min(30 s, 1 s x 2^attempt) plus 0-1 s jitter. `random` is
 * injectable for tests; jitter only spreads reconnects and never touches tracked data.
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
  return base + Math.floor(random() * 1000);
}

/** Protocol §3: at most 2 location messages per second. We send at most one per second. */
export const MIN_FIX_INTERVAL_MS = 1000;

export function shouldSendFix(lastSentAtMs: number | null, nowMs: number): boolean {
  return lastSentAtMs === null || nowMs - lastSentAtMs >= MIN_FIX_INTERVAL_MS;
}

/**
 * Close codes after which reconnecting cannot help (protocol §6): the server refused this user or
 * trip. 1000 is a deliberate close (we stopped, or the trip ended).
 */
export function isTerminalClose(code: number): boolean {
  return code === 1000 || code === 4401 || code === 4403 || code === 4404;
}

/**
 * Safety WebSocket URL. The REST gateway does not proxy WebSockets, so in development the socket
 * goes straight to safety-service's host port (14400) on the same host as the API; behind Nginx
 * in production it is wss://<host>/ws. An explicit override always wins.
 */
export function safetyWsUrl(apiBaseUrl: string, override?: string | null): string {
  if (override) return override;
  const m = /^(https?):\/\/([^/:]+)(?::(\d+))?/i.exec(apiBaseUrl);
  if (!m) throw new Error(`Cannot derive a WebSocket URL from API base "${apiBaseUrl}"`);
  const [, scheme, host, port] = m;
  if (scheme.toLowerCase() === 'https') return `wss://${host}${port ? `:${port}` : ''}/ws`;
  return `ws://${host}:14400/ws`;
}

export interface MyBooking {
  id: number;
  trip_id: number;
  status: string;
  depart_at: string;
  arrive_at: string;
  route_name?: string;
  origin_name?: string;
  destination_name?: string;
  plate_no?: string;
}

/** How far before departure / after arrival a booking counts as the current trip. */
export const TRACKING_WINDOW_MS = 30 * 60 * 1000;

/**
 * The booking to track right now: a confirmed booking whose trip window
 * [depart - 30 min, arrive + 30 min] contains `now`, earliest departure first.
 */
export function pickTrackableBooking(bookings: MyBooking[], nowMs: number): MyBooking | null {
  const live = bookings
    .filter((b) => b.status === 'confirmed')
    .filter((b) => {
      const depart = Date.parse(b.depart_at);
      const arrive = Date.parse(b.arrive_at);
      return Number.isFinite(depart) && Number.isFinite(arrive) &&
        nowMs >= depart - TRACKING_WINDOW_MS && nowMs <= arrive + TRACKING_WINDOW_MS;
    })
    .sort((a, b) => Date.parse(a.depart_at) - Date.parse(b.depart_at));
  return live[0] ?? null;
}
