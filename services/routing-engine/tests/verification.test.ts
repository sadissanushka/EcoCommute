import { pool } from '../src/graph/db.js';
import request from 'supertest';
import { RoadGraph } from '../src/graph/graph.js';
import { seedColomboNetworkIntoGraph } from '../src/graph/seedColombo.js';
import { createServer } from '../src/api/server.js';
import { signTestJwt } from '../src/api/auth.js';

describe('Corporate email verification gate on carpool routes', () => {
  const graph = new RoadGraph();
  seedColomboNetworkIntoGraph(graph);
  const app = createServer(graph);

  const unverified = signTestJwt({ userId: 77, email: 'emp77@syscolabs.com', corporateVerified: false });
  const verified = signTestJwt({ userId: 5, email: 'emp1@syscolabs.com' });

  const ride = {
    type: 'request',
    origin: { lat: 6.899412, lng: 79.922911 },
    destination: { lat: 6.9344, lng: 79.8428 },
  };

  test.each([
    ['post', '/rides'],
    ['get', '/rides'],
    ['get', '/matches'],
    ['post', '/matches'],
    ['post', '/matches/confirm'],
  ])('%s %s returns 403 UNVERIFIED_CORPORATE_EMAIL for an unverified account', async (method, path) => {
    const res = await (request(app) as any)[method](path)
      .set('Authorization', `Bearer ${unverified}`)
      .send(method === 'post' ? ride : undefined);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UNVERIFIED_CORPORATE_EMAIL');
  });

  test('verified account can publish and list rides', async () => {
    const create = await request(app).post('/rides').set('Authorization', `Bearer ${verified}`).send(ride);
    expect(create.status).toBe(201);

    const list = await request(app).get('/rides').set('Authorization', `Bearer ${verified}`);
    expect(list.status).toBe(200);
  });

  test('POST /route stays open to unauthenticated callers', async () => {
    const res = await request(app)
      .post('/route')
      .send({ origin: ride.origin, destination: ride.destination });
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });
});

afterAll(async () => { await pool.end(); });
