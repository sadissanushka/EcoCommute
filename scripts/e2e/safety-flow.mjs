// Module 4 end-to-end flow against the running Compose stack (see run-safety-e2e.sh).
//
// Everything goes through the public entry points a client uses: the API gateway (:18080) for
// REST and the safety service (:14400/ws) for WebSockets. No database writes, no stubs: the OTP
// code is read from the safety-service log, which is where the mailer writes it when SMTP_HOST is
// unset (the default for this stack).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../services/safety/package.json', import.meta.url));
const WebSocket = require('ws');

const API = process.env.E2E_API || 'http://localhost:18080';
const WS_URL = process.env.E2E_WS || 'ws://localhost:14400/ws';
const SAFETY_CONTAINER = process.env.E2E_SAFETY_CONTAINER || 'shuttle_safety_service';
const SEED_PASSWORD = 'Password123!'; // documented in docker/seed.sql
const SHUTTLE_TRIP_ID = 1; // seeded: route 1, driver1@syscolabs.com, departs now() + 2 h

let passed = 0;
const sockets = [];

function fail(msg, extra) {
  console.error(`\n✗ ${msg}`);
  if (extra !== undefined) console.error(typeof extra === 'string' ? extra : JSON.stringify(extra, null, 2));
  for (const s of sockets) s.terminate();
  process.exit(1);
}
function ok(msg) {
  passed += 1;
  console.log(`✓ ${msg}`);
}
function expect(cond, msg, extra) {
  if (!cond) fail(msg, extra);
  ok(msg);
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json, headers: res.headers };
}

async function login(email, password = SEED_PASSWORD) {
  const res = await api('POST', '/api/v1/auth/login', { body: { email, password } });
  if (res.status !== 200) fail(`login ${email} -> ${res.status}`, res.body);
  return res.body.tokens?.accessToken ?? res.body.accessToken;
}

/** Latest OTP the mailer logged for this address. */
function otpFromLog(email) {
  const log = execFileSync('docker', ['logs', SAFETY_CONTAINER], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const re = new RegExp(`to=${email.replace(/[.+]/g, '\\$&')}[^\\n]*\\n[^\\n]*code is (\\d{6})`, 'g');
  let code = null;
  for (const m of log.matchAll(re)) code = m[1];
  return code;
}

/** Opens an authenticated socket (bearer subprotocol) and collects every message it receives. */
function openSocket(token, label) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, [`bearer.${token}`]);
    sockets.push(ws);
    ws.inbox = [];
    ws.waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      ws.inbox.push(msg);
      ws.waiters = ws.waiters.filter((w) => !(w.pred(msg) && (w.resolve(msg), true)));
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', (e) => reject(new Error(`${label} socket: ${e.message}`)));
    ws.once('close', (code, reason) => {
      ws.closeInfo = { code, reason: reason.toString() };
    });
  });
}

function waitFor(ws, pred, label, ms = 5000) {
  const seen = ws.inbox.find(pred);
  if (seen) return Promise.resolve(seen);
  return new Promise((resolve) => {
    const t = setTimeout(() => fail(`timed out waiting for ${label}`, ws.inbox.slice(-5)), ms);
    ws.waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
  });
}

function closeCode(ws, ms = 5000) {
  if (ws.closeInfo) return Promise.resolve(ws.closeInfo);
  return new Promise((resolve) => {
    const t = setTimeout(() => fail('socket did not close'), ms);
    ws.once('close', (code, reason) => (clearTimeout(t), resolve({ code, reason: reason.toString() })));
  });
}

async function main() {
  console.log(`EcoCommute Module 4 e2e against ${API} and ${WS_URL}\n`);

  // 1. Sign-up: new employees start unverified.
  const email = `e2e.${Date.now()}@syscolabs.com`;
  const password = 'E2e-Commute-2026!';
  const reg = await api('POST', '/api/v1/auth/register', {
    body: { email, password, fullName: 'E2E Commuter', gender: 'female' },
  });
  expect(reg.status === 201, 'register a new employee via the gateway', reg.body);
  expect(reg.body.user?.corporateVerified === false, 'new account starts unverified', reg.body.user);
  let rider = reg.body.tokens.accessToken;

  // 2. Booking is gated on corporate verification.
  const gated = await api('POST', `/api/v1/trips/${SHUTTLE_TRIP_ID}/bookings`, { token: rider, body: { partySize: 1 } });
  expect(gated.status === 403, 'unverified employee cannot book a seat (403)', gated.body);

  // 3. OTP verification through the gateway (both the bare and the /api/v1 path).
  const otpReq = await api('POST', '/api/v1/otp/request', { body: { email } });
  expect(otpReq.status === 200, 'request an OTP via /api/v1/otp/request', otpReq.body);
  const resend = await api('POST', '/otp/request', { body: { email } });
  expect(resend.status === 429 && resend.headers.get('retry-after'), 'resend inside the cooldown is refused with Retry-After', resend.body);

  let code = null;
  for (let i = 0; i < 10 && !code; i++) {
    code = otpFromLog(email);
    if (!code) await new Promise((r) => setTimeout(r, 300));
  }
  expect(/^\d{6}$/.test(code ?? ''), 'OTP email was produced by the mailer (read from the safety log)');

  const wrong = await api('POST', '/api/v1/otp/confirm', { body: { email, otp: code === '000000' ? '111111' : '000000' } });
  expect(wrong.status === 400 && wrong.body.attemptsRemaining === 4, 'a wrong code is rejected and counted', wrong.body);
  const confirm = await api('POST', '/api/v1/otp/confirm', { body: { email, otp: code } });
  expect(confirm.status === 200 && confirm.body.corporateVerified === true, 'the right code verifies the corporate email', confirm.body);

  // 4. Book a seat on the seeded shuttle trip once verified.
  rider = await login(email, password);
  const me = await api('GET', '/api/v1/auth/me', { token: rider });
  const profile = me.body.user ?? me.body; // /auth/me answers in snake_case, register in camelCase
  expect(me.status === 200 && (profile.corporate_verified ?? profile.corporateVerified) === true, '/auth/me reports the account as verified', me.body);
  const booking = await api('POST', `/api/v1/trips/${SHUTTLE_TRIP_ID}/bookings`, { token: rider, body: { partySize: 1 } });
  expect(booking.status === 201 || booking.status === 200, 'verified employee books a seat', booking.body);

  // 5. Live tracking: the driver streams a fix, the rider receives it.
  const driverToken = await login('driver1@syscolabs.com');
  const driverWs = await openSocket(driverToken, 'driver');
  const riderWs = await openSocket(rider, 'rider');
  driverWs.send(JSON.stringify({ v: 1, type: 'join', shuttleTripId: SHUTTLE_TRIP_ID }));
  riderWs.send(JSON.stringify({ v: 1, type: 'join', shuttleTripId: SHUTTLE_TRIP_ID }));
  const joined = await waitFor(riderWs, (m) => m.type === 'joined', 'rider joined');
  await waitFor(driverWs, (m) => m.type === 'joined', 'driver joined');
  const coreTripId = joined.tripId;
  expect(Number.isInteger(coreTripId), `rider and driver join the trip room (core trip ${coreTripId})`, joined);

  const fix = { lat: 6.9147, lng: 79.9733, speed: 8.2, heading: 90, accuracy: 5, recordedAt: new Date().toISOString() };
  driverWs.send(JSON.stringify({ v: 1, type: 'location', tripId: coreTripId, ...fix }));
  const relayed = await waitFor(riderWs, (m) => m.type === 'location' && m.role === 'driver', 'driver location at the rider');
  expect(Math.abs(relayed.lat - fix.lat) < 1e-6 && Math.abs(relayed.lng - fix.lng) < 1e-6, 'driver fix is relayed to the rider', relayed);

  const ping = Date.now();
  riderWs.send(JSON.stringify({ v: 1, type: 'ping' }));
  await waitFor(riderWs, (m) => m.type === 'pong' && Date.parse(m.timestamp ?? 0) >= ping - 5000, 'pong');
  ok('heartbeat ping is answered with pong');

  // 6. Outsiders are kept out.
  const outsiderWs = await openSocket(await login('emp6@syscolabs.com'), 'outsider');
  outsiderWs.send(JSON.stringify({ v: 1, type: 'join', shuttleTripId: SHUTTLE_TRIP_ID }));
  const denied = await closeCode(outsiderWs);
  expect(denied.code === 4403, 'an employee without a booking is closed with 4403 on join', denied);

  const badWs = new WebSocket(WS_URL, ['bearer.not-a-jwt']);
  sockets.push(badWs);
  const badClose = await closeCode(badWs);
  expect(badClose.code === 4401, 'an invalid token is closed with 4401 (not a bare 1006)', badClose);

  // 7. SOS: the rider raises it, the room hears it, the company admin acknowledges and resolves.
  const half = await api('POST', '/api/v1/safety/sos', { token: rider, body: { tripId: coreTripId, lat: fix.lat } });
  expect(half.status === 400, 'SOS with only one coordinate is rejected', half.body);

  const sos = await api('POST', '/api/v1/safety/sos', { token: rider, body: { tripId: coreTripId, ...fix, note: 'e2e' } });
  expect(sos.status === 201 && sos.body.event?.id, 'rider raises an SOS with location', sos.body);
  const sosId = sos.body.event.id;
  await waitFor(driverWs, (m) => m.type === 'sos', 'SOS broadcast to the trip room');
  ok('SOS is broadcast to the trip room');

  const admin = await login('admin@syscolabs.com');
  const active = await api('GET', '/api/v1/safety/sos/active', { token: admin });
  expect(active.status === 200 && active.body.events.some((e) => e.id === sosId), 'company admin sees the open SOS', active.body);
  const notAdmin = await api('POST', `/api/v1/safety/sos/${sosId}/ack`, { token: rider });
  expect(notAdmin.status === 403, 'a rider cannot acknowledge an SOS', notAdmin.body);
  const ack = await api('POST', `/api/v1/safety/sos/${sosId}/ack`, { token: admin });
  expect(ack.status === 200 && ack.body.event.status === 'acknowledged', 'admin acknowledges the SOS', ack.body);
  const resolved = await api('POST', `/api/v1/safety/sos/${sosId}/resolve`, { token: admin, body: { note: 'Called the rider; false alarm (e2e).' } });
  expect(resolved.status === 200 && resolved.body.event.status === 'resolved', 'admin resolves the SOS with a note', resolved.body);

  for (const s of sockets) s.close(1000);
  console.log(`\nAll ${passed} checks passed.`);
}

main().catch((err) => fail(err.stack || String(err)));
