import request from 'supertest';
import { RoadGraph } from '../src/graph/graph.js';
import { createServer } from '../src/api/server.js';
import { pool } from '../src/graph/db.js';
import { signTestJwt } from '../src/api/auth.js';

describe('Routing Engine API Endpoints', () => {
  let graph: RoadGraph;
  let app: ReturnType<typeof createServer>;

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(() => {
    graph = new RoadGraph();

    // Node 1: Fort (6.9344, 79.8428)
    graph.addNode({ id: '1', lat: 6.9344, lng: 79.8428 });
    // Node 2: Slave Island (6.9218, 79.8533)
    graph.addNode({ id: '2', lat: 6.9218, lng: 79.8533 });

    graph.addEdge({
      id: 'e1',
      source: '1',
      target: '2',
      distanceM: 1800,
      speedKmh: 45,
      isOneway: false,
    });

    app = createServer(graph);
  });

  test('GET /health returns service status and graph info', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('routing-engine');
    expect(res.body.graph.nodeCount).toBe(2);
    expect(res.body.graph.edgeCount).toBe(2); // bidirectional
  });

  test('POST /route fails with 400 on invalid coordinates', async () => {
    const res = await request(app)
      .post('/route')
      .send({
        origin: { lat: 999, lng: 79.8 }, // Invalid latitude > 90
        destination: { lat: 6.92, lng: 79.85 },
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid request body');
  });

  test('POST /route fails with 400 on missing parameters', async () => {
    const res = await request(app)
      .post('/route')
      .send({});

    expect(res.status).toBe(400);
  });

  test('POST /route fails with 400 on unsupported algorithm', async () => {
    const res = await request(app)
      .post('/route')
      .send({
        origin: { lat: 6.92, lng: 79.85 },
        destination: { lat: 6.93, lng: 79.86 },
        algorithm: 'floyd-warshall',
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid request body');
  });

  test('POST /route computes route using A* when snapped nodes exist', async () => {
    jest.spyOn(RoadGraph, 'snapToNearestNode').mockImplementation(async (pt) => {
      if (Math.abs(pt.lat - 6.9344) < 0.01) {
        return { nodeId: '1', distanceM: 5, location: { lat: 6.9344, lng: 79.8428 } };
      }
      return { nodeId: '2', distanceM: 10, location: { lat: 6.9218, lng: 79.8533 } };
    });

    const res = await request(app)
      .post('/route')
      .send({
        origin: { lat: 6.9344, lng: 79.8428 },
        destination: { lat: 6.9218, lng: 79.8533 },
        algorithm: 'astar',
        mode: 'distance',
      });

    expect(res.status).toBe(200);
    expect(res.body.algorithm).toBe('astar');
    expect(res.body.distanceM).toBe(1800);
    expect(res.body.nodeCount).toBe(2);
    expect(res.body.nodesExpanded).toBeGreaterThan(0);
    jest.restoreAllMocks();
  });

  test('POST /route supports ordered waypoints and returns leg breakdown (Contract C1)', async () => {
    graph.addNode({ id: '3', lat: 6.9065, lng: 79.8510 });
    graph.addEdge({
      id: 'e2',
      source: '2',
      target: '3',
      distanceM: 1500,
      speedKmh: 40,
      isOneway: false,
    });

    const res = await request(app)
      .post('/route')
      .send({
        origin: { lat: 6.9344, lng: 79.8428 },
        waypoints: [{ lat: 6.9218, lng: 79.8533 }],
        destination: { lat: 6.9065, lng: 79.8510 },
        algorithm: 'astar',
        mode: 'distance',
      });

    expect(res.status).toBe(200);
    expect(res.body.distanceM).toBe(3300);
    expect(res.body.legs).toHaveLength(2);
  });

  test('POST /rides rejects unauthenticated callers with 401 and operates end-to-end when authenticated', async () => {
    const unauthRes = await request(app).post('/rides').send({});
    expect(unauthRes.status).toBe(401);

    const token = signTestJwt({ userId: 2, email: 'driver1@syscolabs.com', role: 'driver' });

    const postOffer = await request(app)
      .post('/rides')
      .set('Authorization', `Bearer ${token}`)
      .send({
        type: 'offer',
        userId: '2',
        userName: 'Test Driver',
        origin: { lat: 6.9040, lng: 79.9540 },
        destination: { lat: 6.9344, lng: 79.8428 },
        seats: 2,
        womenOnly: false,
      });
    expect(postOffer.status).toBe(201);

    const rider = signTestJwt({ userId: 5, email: 'emp1@syscolabs.com' });
    const postRequest = await request(app)
      .post('/rides')
      .set('Authorization', `Bearer ${rider}`)
      .send({
        type: 'request',
        userId: '5',
        userName: 'Test Rider',
        origin: { lat: 6.8980, lng: 79.9210 },
        destination: { lat: 6.9344, lng: 79.8428 },
        seats: 1,
        womenOnly: false,
      });
    expect(postRequest.status).toBe(201);

    const offerId = postOffer.body.data.id;
    const requestId = postRequest.body.data.id;

    const matchesRes = await request(app)
      .get(`/matches?rideId=${requestId}`)
      .set('Authorization', `Bearer ${rider}`);
    expect(matchesRes.status).toBe(200);
    expect(matchesRes.body.matchesCount).toBeGreaterThanOrEqual(1);

    const confirmRes = await request(app)
      .post('/matches/confirm')
      .set('Authorization', `Bearer ${rider}`)
      .send({ offerId, requestId });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.match.status).toBe('confirmed');
  });
});
