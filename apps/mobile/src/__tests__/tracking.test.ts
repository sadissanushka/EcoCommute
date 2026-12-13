import {
  buildSosRequest,
  describeAlert,
  fixFromPosition,
  isFreshFix,
  isTerminalClose,
  pickTrackableBooking,
  reconnectDelayMs,
  safetyWsUrl,
  shouldSendFix,
  MyBooking,
} from '../lib/tracking';
import { HEARTBEAT_TIMEOUT_CODE, RefreshResult, SafetySocket, SafetySocketDeps, SocketStatus } from '../services/safetySocket';

describe('tracking helpers', () => {
  test('converts a device position, dropping unknown speed/heading', () => {
    const fix = fixFromPosition({
      coords: { latitude: 6.9042, longitude: 79.9547, accuracy: 8.5, speed: -1, heading: null },
      timestamp: Date.UTC(2026, 11, 13, 8, 30, 0),
    });
    expect(fix).toEqual({ lat: 6.9042, lng: 79.9547, accuracy: 8.5, recordedAt: '2026-12-13T08:30:00.000Z' });

    const moving = fixFromPosition({
      coords: { latitude: 1, longitude: 2, accuracy: 4, speed: 11.4, heading: 260 },
      timestamp: 0,
    });
    expect(moving.speed).toBe(11.4);
    expect(moving.heading).toBe(260);
  });

  test('backoff doubles from 1 s, caps at 30 s, and adds under 1 s of jitter', () => {
    expect(reconnectDelayMs(0, () => 0)).toBe(1000);
    expect(reconnectDelayMs(1, () => 0)).toBe(2000);
    expect(reconnectDelayMs(4, () => 0)).toBe(16000);
    expect(reconnectDelayMs(5, () => 0)).toBe(30000);
    expect(reconnectDelayMs(12, () => 0)).toBe(30000);
    expect(reconnectDelayMs(0, () => 0.999)).toBe(1999);
  });

  test('sends at most one fix per second', () => {
    expect(shouldSendFix(null, 5000)).toBe(true);
    expect(shouldSendFix(5000, 5999)).toBe(false);
    expect(shouldSendFix(5000, 6000)).toBe(true);
  });

  test('treats refusals and normal closure as terminal', () => {
    [1000, 4401, 4403, 4404].forEach((c) => expect(isTerminalClose(c)).toBe(true));
    [1001, 1006, 1011, 4429].forEach((c) => expect(isTerminalClose(c)).toBe(false));
  });

  test('derives the safety socket URL from the API base', () => {
    expect(safetyWsUrl('http://10.0.2.2:18080')).toBe('ws://10.0.2.2:14400/ws');
    expect(safetyWsUrl('http://192.168.1.20:18080/')).toBe('ws://192.168.1.20:14400/ws');
    expect(safetyWsUrl('https://api.example.lk')).toBe('wss://api.example.lk/ws');
    expect(safetyWsUrl('http://x:1', 'ws://override:9/ws')).toBe('ws://override:9/ws');
    expect(() => safetyWsUrl('not a url')).toThrow();
  });

  test('picks the confirmed booking whose trip window contains now', () => {
    const now = Date.UTC(2026, 11, 13, 8, 0, 0);
    const at = (minutes: number) => new Date(now + minutes * 60000).toISOString();
    const b = (id: number, status: string, departMin: number, arriveMin: number): MyBooking => ({
      id, trip_id: id * 10, status, depart_at: at(departMin), arrive_at: at(arriveMin),
    });
    expect(pickTrackableBooking([], now)).toBeNull();
    expect(pickTrackableBooking([b(1, 'confirmed', 120, 180)], now)).toBeNull(); // too early
    expect(pickTrackableBooking([b(1, 'confirmed', -120, -40)], now)).toBeNull(); // long over
    expect(pickTrackableBooking([b(1, 'cancelled', -5, 40)], now)).toBeNull();
    expect(pickTrackableBooking([b(1, 'confirmed', 25, 80)], now)?.id).toBe(1); // boarding soon
    expect(pickTrackableBooking([b(1, 'confirmed', -60, -20)], now)?.id).toBe(1); // just arrived
    expect(pickTrackableBooking([b(2, 'confirmed', 10, 60), b(3, 'confirmed', -10, 30)], now)?.id).toBe(3);
  });
});

/** Minimal in-memory WebSocket standing in for React Native's. */
class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  closedWith: number | null = null;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: { data: any }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  constructor(public url: string, public protocols?: string | string[]) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
  }
  serverOpen() {
    this.readyState = 1;
    this.onopen?.({});
  }
  serverSend(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe('SafetySocket protocol client', () => {
  let clock: number;
  let timers: { fn: () => void; ms: number }[];
  let statuses: SocketStatus[];
  let messages: any[];
  let joinedTrip: number | null;

  let cleared: Set<unknown>;

  const make = (token: string | null = 'jwt-abc', extra: Partial<SafetySocketDeps> = {}) =>
    new SafetySocket(
      'ws://10.0.2.2:14400/ws',
      () => token,
      42,
      {
        onStatus: (s) => statuses.push(s),
        onJoined: (id) => (joinedTrip = id),
        onServerMessage: (m) => messages.push(m),
      },
      {
        WebSocketImpl: FakeSocket as any,
        now: () => clock,
        setTimer: (fn, ms) => {
          timers.push({ fn, ms });
          return timers.length;
        },
        clearTimer: (h) => cleared.add(h),
        random: () => 0,
        heartbeatMs: 0, // heartbeat tests opt in
        ...extra,
      }
    );

  beforeEach(() => {
    FakeSocket.instances = [];
    clock = 1_000_000;
    timers = [];
    statuses = [];
    messages = [];
    joinedTrip = null;
    cleared = new Set();
  });

  const joinedSocket = () => {
    const s = make();
    s.start();
    const ws = FakeSocket.instances[0];
    ws.serverOpen();
    ws.serverSend({ v: 1, type: 'joined', tripId: 7, shuttleTripId: 42, tripStatus: 'in_progress' });
    return { s, ws };
  };

  test('authenticates with the bearer subprotocol and joins by shuttle trip id', () => {
    const { ws } = joinedSocket();
    expect(ws.url).toBe('ws://10.0.2.2:14400/ws');
    expect(ws.protocols).toEqual(['bearer.jwt-abc']);
    expect(ws.sent[0]).toEqual({ v: 1, type: 'join', shuttleTripId: 42 });
    expect(joinedTrip).toBe(7);
    expect(statuses).toEqual(['connecting', 'joined']);
  });

  test('does not connect without a token', () => {
    const s = make(null);
    s.start();
    expect(FakeSocket.instances).toHaveLength(0);
    expect(s.currentStatus).toBe('refused');
  });

  test('sends location messages for the core trip id, at most once per second', () => {
    const { s, ws } = joinedSocket();
    const fix = { lat: 6.9, lng: 79.9, accuracy: 5, recordedAt: '2026-12-13T08:30:00.000Z' };
    expect(s.sendFix(fix)).toBe(true);
    clock += 400;
    expect(s.sendFix(fix)).toBe(false);
    clock += 600;
    expect(s.sendFix(fix)).toBe(true);
    const locs = ws.sent.filter((m) => m.type === 'location');
    expect(locs).toHaveLength(2);
    expect(locs[0]).toEqual({ v: 1, type: 'location', tripId: 7, ...fix });
  });

  test('does not send fixes before the room is joined', () => {
    const s = make();
    s.start();
    FakeSocket.instances[0].serverOpen();
    expect(s.sendFix({ lat: 1, lng: 2, recordedAt: '2026-12-13T08:30:00.000Z' })).toBe(false);
  });

  test('passes server alerts through', () => {
    const { ws } = joinedSocket();
    ws.serverSend({ v: 1, type: 'anomaly', tripId: 7, level: 'warning', distanceM: 320 });
    expect(messages).toEqual([{ v: 1, type: 'anomaly', tripId: 7, level: 'warning', distanceM: 320 }]);
  });

  test('reconnects with backoff after an unexpected drop and re-joins', () => {
    const { s, ws } = joinedSocket();
    ws.serverClose(1006);
    expect(s.currentStatus).toBe('reconnecting');
    expect(timers.map((t) => t.ms)).toEqual([1000]);
    timers[0].fn();
    const ws2 = FakeSocket.instances[1];
    ws2.serverClose(1006);
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000]);
    timers[1].fn();
    const ws3 = FakeSocket.instances[2];
    ws3.serverOpen();
    expect(ws3.sent[0]).toEqual({ v: 1, type: 'join', shuttleTripId: 42 });
    ws3.serverSend({ v: 1, type: 'joined', tripId: 7 });
    expect(s.currentStatus).toBe('joined');
  });

  test('stops for good when the server refuses the trip (4403)', () => {
    const s = make();
    s.start();
    FakeSocket.instances[0].serverOpen();
    FakeSocket.instances[0].serverClose(4403, 'Forbidden: not a participant of this trip');
    expect(s.currentStatus).toBe('refused');
    expect(timers).toHaveLength(0);
  });

  test('ends tracking on trip_end and on an already-completed trip', () => {
    const { s, ws } = joinedSocket();
    ws.serverSend({ v: 1, type: 'trip_end', tripId: 7 });
    expect(s.currentStatus).toBe('ended');
    expect(ws.closedWith).toBe(1000);

    const s2 = make();
    s2.start();
    const w = FakeSocket.instances[1];
    w.serverOpen();
    w.serverSend({ v: 1, type: 'joined', tripId: 8, tripStatus: 'completed' });
    expect(s2.currentStatus).toBe('ended');
  });

  test('a deliberate stop closes with 1000 and never reconnects', () => {
    const { s, ws } = joinedSocket();
    s.stop();
    expect(ws.closedWith).toBe(1000);
    expect(s.currentStatus).toBe('idle');
    ws.serverClose(1006);
    expect(timers).toHaveLength(0);
  });
});

describe('SafetySocket session renewal and heartbeat', () => {
  let timers: { fn: () => void; ms: number; id: number }[];
  let cleared: Set<unknown>;
  let statuses: SocketStatus[];
  let token: string;

  const make = (extra: Partial<SafetySocketDeps>) =>
    new SafetySocket('ws://h:14400/ws', () => token, 42, { onStatus: (s) => statuses.push(s) }, {
      WebSocketImpl: FakeSocket as any,
      now: () => 0,
      setTimer: (fn, ms) => {
        const id = timers.length + 1;
        timers.push({ fn, ms, id });
        return id;
      },
      clearTimer: (h) => cleared.add(h),
      random: () => 0,
      heartbeatMs: 0,
      ...extra,
    });
  const live = () => timers.filter((t) => !cleared.has(t.id));
  const flush = () => new Promise((r) => setImmediate(r));
  const join = (ws: FakeSocket) => {
    ws.serverOpen();
    ws.serverSend({ v: 1, type: 'joined', tripId: 7 });
  };

  beforeEach(() => {
    FakeSocket.instances = [];
    timers = [];
    cleared = new Set();
    statuses = [];
    token = 'old-jwt';
  });

  test('on 4401 it refreshes the token and rejoins with the new one', async () => {
    const refreshToken = jest.fn(async (): Promise<RefreshResult> => {
      token = 'new-jwt';
      return 'refreshed';
    });
    const s = make({ refreshToken });
    s.start();
    join(FakeSocket.instances[0]);
    FakeSocket.instances[0].serverClose(4401, 'Token expired');
    await flush();
    expect(refreshToken).toHaveBeenCalledTimes(1);
    const ws2 = FakeSocket.instances[1];
    expect(ws2.protocols).toEqual(['bearer.new-jwt']);
    join(ws2);
    expect(s.currentStatus).toBe('joined');
  });

  test('a second 4401 right after a refresh stops instead of looping', async () => {
    const refreshToken = jest.fn(async (): Promise<RefreshResult> => 'refreshed');
    const s = make({ refreshToken });
    s.start();
    FakeSocket.instances[0].serverClose(4401);
    await flush();
    FakeSocket.instances[1].serverClose(4401);
    await flush();
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(s.currentStatus).toBe('refused');
  });

  test('an expired session stops tracking; an unreachable auth service backs off and retries', async () => {
    const expired = make({ refreshToken: async () => 'expired' });
    expired.start();
    FakeSocket.instances[0].serverClose(4401);
    await flush();
    expect(expired.currentStatus).toBe('refused');

    const offline = make({ refreshToken: async () => 'unavailable' });
    offline.start();
    FakeSocket.instances[1].serverClose(4401);
    await flush();
    expect(offline.currentStatus).toBe('reconnecting');
    expect(live().map((t) => t.ms)).toEqual([1000]);
  });

  test('without a refresher 4401 is still terminal', () => {
    const s = make({});
    s.start();
    FakeSocket.instances[0].serverClose(4401);
    expect(s.currentStatus).toBe('refused');
  });

  test('pings while joined and keeps the connection while pongs arrive', () => {
    const s = make({ heartbeatMs: 25000, pongTimeoutMs: 10000 });
    s.start();
    const ws = FakeSocket.instances[0];
    join(ws);
    live().find((t) => t.ms === 25000)!.fn();
    expect(ws.sent.filter((m) => m.type === 'ping')).toHaveLength(1);
    ws.serverSend({ v: 1, type: 'pong' });
    expect(live().some((t) => t.ms === 10000)).toBe(false); // deadline cleared by the pong
    expect(s.currentStatus).toBe('joined');
  });

  test('drops a silent (half-open) connection and reconnects', () => {
    const s = make({ heartbeatMs: 25000, pongTimeoutMs: 10000 });
    s.start();
    const ws = FakeSocket.instances[0];
    join(ws);
    live().find((t) => t.ms === 25000)!.fn();
    live().find((t) => t.ms === 10000)!.fn(); // no pong in time
    expect(ws.closedWith).toBe(HEARTBEAT_TIMEOUT_CODE);
    expect(s.currentStatus).toBe('reconnecting');
    live().find((t) => t.ms === 1000)!.fn();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  test('stop() cancels the heartbeat', () => {
    const s = make({ heartbeatMs: 25000 });
    s.start();
    join(FakeSocket.instances[0]);
    s.stop();
    expect(live()).toHaveLength(0);
  });
});

describe('trip-bound SOS and alert text', () => {
  const now = Date.UTC(2026, 11, 13, 8, 30, 0);
  const fix = (agoSec: number) => ({ lat: 6.9, lng: 79.9, recordedAt: new Date(now - agoSec * 1000).toISOString() });

  test('only a fix from the last 2 minutes counts as current', () => {
    expect(isFreshFix(fix(30), now)).toBe(true);
    expect(isFreshFix(fix(121), now)).toBe(false);
    expect(isFreshFix(null, now)).toBe(false);
  });

  test('SOS carries the core trip id and the last fresh fix', () => {
    expect(buildSosRequest(11, fix(5), now, 'n')).toEqual({ tripId: 11, lat: 6.9, lng: 79.9, note: 'n' });
  });

  test('SOS drops a stale fix but keeps the trip, and is trip-less when not tracking', () => {
    expect(buildSosRequest(11, fix(600), now, 'n')).toEqual({ tripId: 11, note: 'n' });
    expect(buildSosRequest(null, fix(5), now, 'n')).toEqual({ lat: 6.9, lng: 79.9, note: 'n' });
    expect(buildSosRequest(null, null, now, 'n')).toEqual({ note: 'n' });
  });

  test('describes server alerts for the tracking card', () => {
    expect(describeAlert({ type: 'anomaly', level: 'warning', distanceM: 320.4 })).toBe(
      'Route deviation warning: vehicle 320 m off the planned route'
    );
    expect(describeAlert({ type: 'anomaly', level: 'stall', stationarySec: 185.2 })).toBe('Vehicle stationary for 185 s');
    expect(describeAlert({ type: 'anomaly', level: 'signal_lost', silentSec: 150 })).toBe(
      'No GPS from the vehicle for 150 s: safety coordinators alerted'
    );
    expect(describeAlert({ type: 'anomaly', level: 'signal_restored', gapSec: 300 })).toBe('Vehicle GPS signal restored');
    expect(describeAlert({ type: 'anomaly', level: 'overdue', overdueMin: 22 })).toBe(
      'Trip is 22 min past its planned arrival: safety coordinators alerted'
    );
    expect(describeAlert({ type: 'sos', trigger: 'auto_anomaly' })).toBe('Automatic SOS raised on this trip');
    expect(describeAlert({ type: 'trip_end' })).toBe('Trip completed');
    expect(describeAlert({ type: 'location' })).toBeNull();
    expect(describeAlert(null)).toBeNull();
  });
});
