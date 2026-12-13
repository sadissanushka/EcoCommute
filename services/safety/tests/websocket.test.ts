import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { config } from '../src/config';
import { app, server, wss } from '../src/server';
import { pool } from '../src/db/pool';
import { gpsBuffer } from '../src/websocket/gpsIngestion';
import { mailerService } from '../src/services/mailer';
import { pointToRouteDistanceMeters } from '../src/detector/routeDistance';
import { CORRIDOR, USERS, createCarpoolTrip, deleteTrips, tokenFor } from './helpers';

/**
 * Two-client live tracking against the real server and database:
 * JWT handshake, trip-room authorisation, location fan-out, persisted GPS points,
 * deviation escalation -> anomaly_log -> auto-SOS, and shuttle-trip bridging.
 */

type Msg = Record<string, any>;

class Client {
  ws: WebSocket;
  inbox: Msg[] = [];
  closeCode: number | null = null;
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];

  constructor(port: number, token: string) {
    this.ws = new WebSocket(`ws://localhost:${port}/ws`, [`bearer.${token}`]);
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.inbox.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.resolve(m), false) : true));
    });
    this.ws.on('close', (code) => (this.closeCode = code));
  }
  open() {
    return new Promise<void>((res, rej) => {
      this.ws.once('open', () => res());
      this.ws.once('error', rej);
    });
  }
  send(m: Msg) {
    this.ws.send(JSON.stringify({ v: 1, ...m }));
  }
  next(pred: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
    const hit = this.inbox.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out waiting for message')), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  }
  closed(): Promise<number> {
    return this.closeCode !== null
      ? Promise.resolve(this.closeCode)
      : new Promise((res) => this.ws.once('close', (c) => res(c)));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Real-time tracking over WebSocket', () => {
  let srv: http.Server;
  let port: number;
  let tripId: number;
  let mirroredShuttleTrip: number | null = null;
  const clients: Client[] = [];
  const connect = async (token: string) => {
    const c = new Client(port, token);
    clients.push(c);
    await c.open();
    return c;
  };

  beforeAll(async () => {
    jest.spyOn(mailerService, 'sendMail').mockResolvedValue(undefined);
    tripId = await createCarpoolTrip();
    srv = server.listen(0);
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as any).port;
  });

  afterAll(async () => {
    clients.forEach((c) => c.ws.close());
    wss.close();
    srv.close();
    gpsBuffer.stop();
    await deleteTrips(tripId, ...(mirroredShuttleTrip ? [mirroredShuttleTrip] : []));
    await pool.end();
  });

  const closeOf = (ws: WebSocket) =>
    new Promise<{ code: number; reason: string }>((res) => ws.once('close', (code, reason) => res({ code, reason: reason.toString() })));

  it('closes with 4401 (not an HTTP 401) for an invalid token, so clients can tell it from a network drop', async () => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`, ['bearer.not-a-jwt']);
    const closed = await closeOf(ws);
    expect(closed.code).toBe(4401);
    expect(closed.reason).toMatch(/invalid or expired/);
  });

  it('closes with 4401 for an already-expired token and without any credentials', async () => {
    const expired = jwt.sign(
      { sub: String(USERS.rider.id), userId: USERS.rider.id, email: USERS.rider.email, role: 'employee', companyId: 1, exp: Math.floor(Date.now() / 1000) - 60 },
      config.jwtSecret
    );
    expect((await closeOf(new WebSocket(`ws://localhost:${port}/ws`, [`bearer.${expired}`]))).code).toBe(4401);
    expect((await closeOf(new WebSocket(`ws://localhost:${port}/ws`))).code).toBe(4401);
  });

  it('closes an open session with 4401 when its token expires', async () => {
    const shortLived = jwt.sign(
      { sub: String(USERS.rider.id), userId: USERS.rider.id, email: USERS.rider.email, role: 'employee', companyId: 1 },
      config.jwtSecret,
      { expiresIn: 1 }
    );
    const c = await connect(shortLived);
    c.send({ type: 'ping' });
    expect((await c.next((m) => m.type === 'pong')).type).toBe('pong'); // usable while valid
    expect(await c.closed()).toBe(4401);
  });

  it('closes with 4403 when a non-participant tries to join', async () => {
    const outsider = await connect(tokenFor(USERS.outsider));
    outsider.send({ type: 'join', tripId });
    expect(await outsider.closed()).toBe(4403);
  });

  it('reports an unpublished corridor instead of inventing one', async () => {
    const rider = await connect(tokenFor(USERS.rider));
    rider.send({ type: 'join', tripId });
    const joined = await rider.next((m) => m.type === 'joined');
    expect(joined.corridor).toBeNull();
    expect(joined.corridorStatus).toBe('unpublished');
    rider.ws.close();
  });

  it('publishes a corridor (driver only) and serves it back', async () => {
    const denied = await request(app)
      .put(`/safety/corridor/${tripId}`)
      .set('Authorization', `Bearer ${tokenFor(USERS.rider)}`)
      .send({ coordinates: CORRIDOR });
    expect(denied.status).toBe(403);

    const put = await request(app)
      .put(`/safety/corridor/${tripId}`)
      .set('Authorization', `Bearer ${tokenFor(USERS.driver)}`)
      .send({ coordinates: CORRIDOR, mildThresholdM: 250, severeThresholdM: 1000 });
    expect(put.status).toBe(200);
    expect(put.body.vertexCount).toBe(5);
    expect(put.body.lengthM).toBeGreaterThan(15000);

    const get = await request(app).get(`/safety/corridor/${tripId}`).set('Authorization', `Bearer ${tokenFor(USERS.rider)}`);
    expect(get.body.coordinates[0]).toEqual({ lat: 6.9319, lng: 79.9832 });
  });

  let driver: Client;
  let rider: Client;
  let admin: Client;

  it('driver, rider and admin join; driver fixes fan out to the rider and are persisted', async () => {
    driver = await connect(tokenFor(USERS.driver));
    rider = await connect(tokenFor(USERS.rider));
    admin = await connect(tokenFor(USERS.admin));
    driver.send({ type: 'join', tripId });
    rider.send({ type: 'join', tripId });
    admin.send({ type: 'subscribe_admin' });
    const dj = await driver.next((m) => m.type === 'joined');
    expect(dj.isDriver).toBe(true);
    expect(dj.corridorStatus).toBe('published');
    await rider.next((m) => m.type === 'joined');
    await admin.next((m) => m.type === 'admin_subscribed');

    driver.send({ type: 'location', tripId, lat: 6.9319, lng: 79.9832, speed: 11, accuracy: 6 });
    const seen = await rider.next((m) => m.type === 'location');
    expect(seen).toMatchObject({ userId: USERS.driver.id, isDriver: true, lat: 6.9319, lng: 79.9832 });

    await gpsBuffer.flush();
    const pts = await pool.query(`SELECT count(*)::int n FROM safety.tracking_points WHERE trip_id = $1`, [tripId]);
    expect(pts.rows[0].n).toBe(1);
  });

  it('rejects locations for a trip the socket has not joined', async () => {
    const other = await connect(tokenFor(USERS.outsider));
    other.send({ type: 'location', tripId, lat: 6.9, lng: 79.9 });
    const err = await other.next((m) => m.type === 'error');
    expect(err.code).toBe('NOT_IN_ROOM');
  });

  it('a mild drift (250-1000 m) raises a warning, a severe one escalates to auto-SOS; all persisted', async () => {
    // Mild: ~440 m south of the Malabe -> Battaramulla segment
    const mild = { lat: 6.8979, lng: 79.939 };
    expect(pointToRouteDistanceMeters(mild, CORRIDOR.map((c) => [c.lng, c.lat] as [number, number])).minDistanceMeters)
      .toBeGreaterThan(250);
    for (let i = 0; i < 3; i++) {
      driver.send({ type: 'location', tripId, lat: mild.lat, lng: mild.lng - i * 0.0002, accuracy: 8 });
      await sleep(550); // stay under the 2 msg/s rate limit
    }
    const warn = await rider.next((m) => m.type === 'anomaly' && m.level === 'warning');
    expect(warn.distanceM).toBeGreaterThan(250);
    expect(warn.distanceM).toBeLessThan(1000);

    // Severe: ~2 km north of Malabe, beyond the 1000 m threshold
    const off = { lat: 6.9222, lng: 79.9547 };
    for (let i = 0; i < 3; i++) {
      driver.send({ type: 'location', tripId, ...off, lat: off.lat + i * 0.0001, accuracy: 8 });
      await sleep(550);
    }

    const sos = await rider.next((m) => m.type === 'sos' && m.trigger === 'auto_anomaly', 5000);
    expect(sos.userId).toBe(USERS.driver.id);
    await admin.next((m) => m.type === 'sos_admin_alert' && m.tripId === tripId);

    const log = await pool.query(`SELECT level FROM safety.anomaly_log WHERE trip_id = $1 ORDER BY id`, [tripId]);
    expect(log.rows.map((r) => r.level)).toEqual(expect.arrayContaining(['warning', 'auto_sos']));
    const ev = await pool.query(`SELECT trigger, status FROM safety.sos_events WHERE trip_id = $1`, [tripId]);
    expect(ev.rows).toEqual([{ trigger: 'auto_anomaly', status: 'open' }]);

    const feed = await request(app).get(`/safety/anomalies?tripId=${tripId}`).set('Authorization', `Bearer ${tokenFor(USERS.admin)}`);
    expect(feed.body.count).toBe(log.rows.length);
  });

  it('a manual SOS over the socket while auto-SOS is open is acknowledged, not duplicated', async () => {
    driver.send({ type: 'sos', tripId, note: 'confirming emergency' });
    const ack = await driver.next((m) => m.type === 'sos_ack');
    expect(ack.created).toBe(false);
  });

  it('serves latest positions to participants and full tracks to admins only', async () => {
    await sleep(600);
    await gpsBuffer.flush();
    const latest = await request(app).get(`/safety/trips/${tripId}/location`).set('Authorization', `Bearer ${tokenFor(USERS.rider)}`);
    expect(latest.status).toBe(200);
    expect(latest.body.positions[0].userId).toBe(USERS.driver.id);

    const riderTrack = await request(app).get(`/safety/trips/${tripId}/track`).set('Authorization', `Bearer ${tokenFor(USERS.rider)}`);
    expect(riderTrack.status).toBe(403);
    const adminTrack = await request(app).get(`/safety/trips/${tripId}/track`).set('Authorization', `Bearer ${tokenFor(USERS.admin)}`);
    expect(adminTrack.body.points.length).toBeGreaterThanOrEqual(7);
  });

  it('mirrors a booking shuttle trip into core.trips when its driver joins by shuttleTripId', async () => {
    const before = await pool.query(`SELECT id FROM core.trips WHERE shuttle_trip_id = 1`);
    const shuttleDriver = await connect(tokenFor(USERS.shuttleDriver));
    shuttleDriver.send({ type: 'join', shuttleTripId: 1 });
    const joined = await shuttleDriver.next((m) => m.type === 'joined');
    expect(joined.shuttleTripId).toBe(1);
    expect(joined.isDriver).toBe(true);
    if (!before.rows.length) mirroredShuttleTrip = joined.tripId;

    const row = await pool.query(`SELECT kind, driver_user_id, company_id FROM core.trips WHERE id = $1`, [joined.tripId]);
    expect(row.rows[0]).toEqual({ kind: 'shuttle', driver_user_id: String(USERS.shuttleDriver.id), company_id: '1' });

    // A rider without a booking on that shuttle is refused
    const noBooking = await connect(tokenFor(USERS.outsider));
    noBooking.send({ type: 'join', shuttleTripId: 1 });
    expect(await noBooking.closed()).toBe(4403);
  });
});
