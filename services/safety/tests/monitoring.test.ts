import request from 'supertest';
import jwt from 'jsonwebtoken';
import { once } from 'events';
import { WebSocket } from 'ws';
import { app, server } from '../src/server';
import { pool } from '../src/db/pool';
import { config } from '../src/config';
import { mailerService } from '../src/services/mailer';
import { ingest } from '../src/websocket/gpsIngestion';
import { AuthUser } from '../src/types';

const bearer = (id: number, role = 'admin', companyId: number | null = 1) =>
  'Bearer ' +
  jwt.sign({ id, role, companyId, corporateVerified: true }, config.jwtSecret, { expiresIn: '10m' });
const admin = bearer(1);
let other: string;
const get = (path: string, auth = admin) =>
  request(app)
    .get('/safety/' + path)
    .set('Authorization', auth);
let tripId: number, user: AuthUser;
const sockets: WebSocket[] = [];
beforeAll(async () => {
  expect(mailerService.mode).toBe('memory');
  const {
    rows: [org],
  } = await pool.query(
    "INSERT INTO core.companies(id,name,email_domains) VALUES($1,'Isolation',ARRAY['example.invalid']) RETURNING id",
    [Date.now()]
  );
  const {
    rows: [operator],
  } = await pool.query(
    "INSERT INTO core.users(company_id,email,full_name,role,corporate_verified) VALUES($1,$2,'Operator','admin',true) RETURNING id",
    [org.id, Date.now() + '@example.invalid']
  );
  other = bearer(Number(operator.id), 'admin', Number(org.id));
  const email = 'driver' + Date.now() + '@example.invalid';
  const {
    rows: [driver],
  } = await pool.query(
    `INSERT INTO core.users(company_id,email,full_name,gender,role,corporate_verified)
 VALUES(1,$1,'Synthetic Driver','female','driver',true) RETURNING id`,
    [email]
  );
  user = { id: Number(driver.id), email, companyId: 1, corporateVerified: true, role: 'driver' };
  await pool.query(
    "INSERT INTO safety.safety_preferences(user_id,emergency_contact_email) VALUES($1,'test@example.invalid')",
    [user.id]
  );
  const {
    rows: [trip],
  } = await pool.query(
    "INSERT INTO core.trips(kind,company_id,driver_user_id) VALUES('carpool',1,$1) RETURNING id",
    [user.id]
  );
  tripId = Number(trip.id);
  await pool.query(
    "INSERT INTO safety.route_boundaries(trip_id,geom) VALUES($1,ST_GeomFromText('LINESTRING(79 6,80 6)',4326))",
    [tripId]
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterAll(async () => {
  sockets.forEach((ws) => ws.terminate());
  server.close();
  await pool.end();
});
async function connect(auth: string) {
  const ticket = await request(app).post('/safety/ticket').set('Authorization', auth).expect(201);
  const port = (server.address() as { port: number }).port;
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws?ticket=' + ticket.body.ticket);
  sockets.push(ws);
  await once(ws, 'open');
  return ws;
}
test('strict preference update preserves contacts and survives reread', async () => {
  const auth = bearer(user.id, 'driver');
  const put = (body: object) => request(app).put('/safety/preferences').set('Authorization', auth).send(body);
  expect((await get('preferences', auth)).body.womenOnly).toBe(false);
  await put({ womenOnly: 'true' }).expect(400);
  await put({ womenOnly: true, userId: 1 }).expect(400);
  await put({ womenOnly: true }).expect(200);
  expect((await get('preferences', auth)).body).toEqual({ eligible: true, womenOnly: true });
  expect(
    (
      await pool.query('SELECT emergency_contact_email FROM safety.safety_preferences WHERE user_id=$1', [
        user.id,
      ])
    ).rows[0].emergency_contact_email
  ).toBe('test@example.invalid');
});
test('tenant and participant restrictions protect snapshots and locations', async () => {
  for (const path of ['latest/', 'corridor/', 'anomalies/']) {
    await get(path + tripId, other).expect(403);
    await get(path + tripId, bearer(5, 'employee')).expect(403);
    await get(path + tripId, '').expect(401);
  }
  await get('admin/incidents', bearer(1, 'admin', null)).expect(403);
  await get('admin/incidents', bearer(5, 'employee')).expect(403);
});
test('real sockets, database transitions, replay, concurrency, recovery and admin actions', async () => {
  const ws = await connect(admin),
    driver = await connect(bearer(user.id, 'driver'));
  const outside = await connect(other);
  const unexpected: string[] = [];
  outside.on('message', (data) => unexpected.push(data.toString()));
  const messages: string[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString()).type));
  async function send(body: object) {
    const reply = once(driver, 'message');
    driver.send(JSON.stringify({ v: 1, tripId, ...body }));
    return JSON.parse((await reply)[0].toString());
  }
  expect((await send({ type: 'join' })).type).toBe('joined');
  let time = Date.now() - 30000;
  const fix = (lat: number) => ({
    v: 1 as const,
    type: 'location' as const,
    tripId,
    lat,
    lng: 79.5,
    accuracy: 5,
    recordedAt: new Date((time += 500)).toISOString(),
  });
  expect((await send({ ...fix(6.02), simulated: true })).code).toBe('DEMO_DISABLED');
  expect(mailerService.getSentMails()).toHaveLength(0);
  expect((await send(fix(6))).type).toBe('location');
  const point = (lat: number) => ingest(user, fix(lat));
  await ingest(user, { ...fix(6.02), accuracy: 101 });
  const first = fix(6.003);
  await Promise.all([ingest(user, first), ingest(user, first)]);
  await point(6.003);
  const history = () => get('anomalies/' + tripId);
  expect((await history()).body.items).toHaveLength(0);
  await point(6.003);
  await point(6.005);
  await point(6.02);
  await point(6.02);
  const severe = fix(6.02);
  await Promise.all(Array.from({ length: 5 }, () => ingest(user, severe)));
  await point(6.02);
  const list = 'admin/incidents?tripId=' + tripId;
  const snapshot = (await get(list).expect(200)).body;
  expect(snapshot.items).toHaveLength(1);
  const incident = snapshot.items[0];
  expect(incident.trigger).toBe('auto_anomaly');
  expect(incident.lng).toBe(79.5);
  const count = await pool.query(
    "SELECT count(*)::int n FROM safety.sos_events WHERE company_id=1 AND status='open'"
  );
  expect(snapshot.summary.pending).toBe(count.rows[0].n);
  expect((await get(list, other)).body.items).toHaveLength(0);
  const path = '/sos/' + incident.id;
  await request(app)
    .post(path + '/ack')
    .set('Authorization', other)
    .expect(403);
  await request(app)
    .post(path + '/ack')
    .set('Authorization', admin)
    .expect(200);
  await request(app)
    .post(path + '/resolve')
    .set('Authorization', admin)
    .send({ note: '   ' })
    .expect(400);
  await request(app)
    .post(path + '/resolve')
    .set('Authorization', admin)
    .send({ note: 'Synthetic recovery' })
    .expect(200);
  await point(6.02);
  await point(6);
  await point(6);
  expect((await history()).body.items.map((i: { level: string }) => i.level)).toEqual([
    'normal',
    'auto_sos',
    'admin_alert',
    'warning',
  ]);
  expect((await get(list)).body.items).toHaveLength(0);
  expect(unexpected).toEqual([]);
  expect(messages).toEqual(
    expect.arrayContaining(['admin_alert', 'sos_admin_alert', 'sos_acknowledged', 'sos_resolved'])
  );
  expect(mailerService.getSentMails()).toHaveLength(1);
  const manual = () =>
    request(app).post('/sos').set('Authorization', bearer(user.id, 'driver')).send({ tripId }).expect(201);
  const results = await Promise.all([manual(), manual(), manual()]);
  expect(new Set(results.map((r) => r.body.event.id)).size).toBe(1);
});
test('a rejected database insert cannot create a success response', async () => {
  const n = mailerService.getSentMails().length;
  await request(app).post('/sos').set('Authorization', bearer(999999999, 'employee')).send({}).expect(503);
  expect(mailerService.getSentMails()).toHaveLength(n);
});
test('shuttle identifiers never reuse a carpool id, even on concurrent first use', async () => {
  const { rows } = await pool.query('SELECT id FROM booking.shuttle_trips ORDER BY id LIMIT 1');
  if (!rows.length) {
    await request(app).post('/safety/shuttles/9999999').set('Authorization', admin).expect(403);
    return;
  }
  const link = () =>
    request(app)
      .post('/safety/shuttles/' + rows[0].id)
      .set('Authorization', admin)
      .expect(200);
  const [first, second] = await Promise.all([link(), link()]);
  expect(first.body.tripId).toBe(second.body.tripId);
  const {
    rows: [trip],
  } = await pool.query('SELECT kind FROM core.trips WHERE id=$1', [first.body.tripId]);
  expect(trip.kind).toBe('shuttle');
});
test('actual severe WebSocket trace rolls back on transaction failure then retries the same fix', async () => {
  const {
    rows: [trip],
  } = await pool.query(
    "INSERT INTO core.trips(kind,company_id,driver_user_id) VALUES('carpool',1,$1) RETURNING id",
    [user.id]
  );
  const id = Number(trip.id);
  const send = async (ws: WebSocket, body: object) => {
    const event = once(ws, 'message');
    ws.send(JSON.stringify({ v: 1, tripId: id, ...body }));
    return JSON.parse((await event)[0].toString());
  };
  const join = async () => {
    const ws = await connect(bearer(user.id, 'driver'));
    expect((await send(ws, { type: 'join' })).type).toBe('joined');
    return ws;
  };
  const ws = await join();
  const fix = { type: 'location', lat: 6.03, lng: 79.6, accuracy: 8 };
  const stamp = Date.now() - 5000;
  const point = (index: number) => ({ ...fix, recordedAt: new Date(stamp + index * 500).toISOString() });
  expect((await send(ws, point(0))).distanceMeters).toBeNull();
  await pool.query(
    "INSERT INTO safety.route_boundaries(trip_id,geom) VALUES($1,ST_GeomFromText('LINESTRING(79 6,80 6)',4326))",
    [id]
  );
  await send(ws, point(1));
  await send(ws, point(2));
  const reconnected = await join();
  const { sosService } = await import('../src/services/sosService');
  const record = sosService.record.bind(sosService);
  const failure = jest.spyOn(sosService, 'record').mockImplementationOnce(async (db, report) => {
    await record(db, report);
    await db.query('SELECT 1/0');
    throw new Error('unreachable');
  });
  expect((await send(reconnected, point(3))).code).toBe('PERSISTENCE_UNAVAILABLE');
  failure.mockRestore();
  expect((await pool.query('SELECT id FROM safety.sos_events WHERE trip_id=$1', [id])).rows).toHaveLength(0);
  const event = new Promise<number>((resolve) =>
    reconnected.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'sos') resolve(msg.eventId);
    })
  );
  await send(reconnected, point(3));
  const eventId = await event;
  const { rows } = await pool.query(
    "SELECT id FROM safety.sos_events WHERE trip_id=$1 AND trigger='auto_anomaly'",
    [id]
  );
  expect(rows.map((row) => Number(row.id))).toEqual([eventId]);
});
