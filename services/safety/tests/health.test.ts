import request from 'supertest';
import jwt from 'jsonwebtoken';
import { app } from '../src/server';
import { config } from '../src/config';
import { pool } from '../src/db/pool';
import { redeemTicket } from '../src/routes/ticket';
import { verifyJwtToken } from '../src/middleware/auth';
import { USERS, tokenFor } from './helpers';

describe('Health probes, JWT validation and WebSocket tickets', () => {
  afterAll(() => pool.end());

  it('GET /healthz reports liveness', async () => {
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body.service).toBe('safety-tracking-service');
  });

  it('GET /readyz confirms the PostGIS connection', async () => {
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body.database).toBe('connected');
  });

  it('accepts auth-service tokens (sub/userId/companyId claims)', () => {
    const user = verifyJwtToken(tokenFor(USERS.rider));
    expect(user).toEqual({ id: 5, email: 'emp1@syscolabs.com', role: 'employee', companyId: 1 });
  });

  it('rejects tokens with no company claim instead of defaulting one', () => {
    const t = jwt.sign({ userId: 5, email: 'emp1@syscolabs.com', role: 'employee' }, config.jwtSecret);
    expect(verifyJwtToken(t)).toBeNull();
  });

  it('rejects tokens with an unknown role', () => {
    const t = jwt.sign({ userId: 5, role: 'superuser', companyId: 1 }, config.jwtSecret);
    expect(verifyJwtToken(t)).toBeNull();
  });

  it('POST /safety/ticket requires a bearer token', async () => {
    expect((await request(app).post('/safety/ticket')).status).toBe(401);
  });

  it('issues a single-use WebSocket ticket bound to the caller', async () => {
    const res = await request(app).post('/safety/ticket').set('Authorization', `Bearer ${tokenFor(USERS.rider)}`);
    expect(res.status).toBe(201);
    expect(res.body.expiresIn).toBe(config.wsTicketTtlSec);
    const first = redeemTicket(res.body.ticket);
    expect(first?.user.id).toBe(USERS.rider.id);
    expect(redeemTicket(res.body.ticket)).toBeNull();
  });
});
