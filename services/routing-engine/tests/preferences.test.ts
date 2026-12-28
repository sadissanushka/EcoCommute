import crypto from 'crypto';
import request from 'supertest';
import { RoadGraph } from '../src/graph/graph.js';
import { pool } from '../src/graph/db.js';
import { createServer } from '../src/api/server.js';
import { signTestJwt } from '../src/api/auth.js';

afterAll(async () => {
  await pool.end();
});
test('account restrictions override false and eligibility is refreshed before confirmation', async () => {
  const app = createServer(new RoadGraph());
  const token = async (gender: string | null) => {
    const email = crypto.randomUUID() + '@example.invalid';
    const {
      rows: [user],
    } = await pool.query(
      `INSERT INTO core.users(company_id,email,full_name,gender,role,corporate_verified)
     VALUES(1,$1,'Test rider',$2,'employee',true) RETURNING id`,
      [email, gender]
    );
    return { id: user.id, auth: 'Bearer ' + signTestJwt({ userId: Number(user.id), email }) };
  };
  const a = await token('female'),
    b = await token('female'),
    unknown = await token(null);
  const ride = { origin: { lat: 6.9, lng: 79.9 }, destination: { lat: 6.91, lng: 79.92 }, womenOnly: false };
  await request(app)
    .post('/rides')
    .set('Authorization', unknown.auth)
    .send({ ...ride, type: 'offer', womenOnly: true })
    .expect(403);
  const offer = await request(app)
    .post('/rides')
    .set('Authorization', a.auth)
    .send({ ...ride, type: 'offer' })
    .expect(201);
  const rider = await request(app)
    .post('/rides')
    .set('Authorization', b.auth)
    .send({ ...ride, type: 'request' })
    .expect(201);
  const pair = { offerId: offer.body.data.id, requestId: rider.body.data.id };
  const matches = async () =>
    (
      await request(app)
        .get('/matches?rideId=' + pair.requestId)
        .set('Authorization', b.auth)
        .expect(200)
    ).body.matches;
  expect(await matches()).toHaveLength(1);
  await pool.query('INSERT INTO safety.safety_preferences(user_id,women_only) VALUES ($1,true)', [b.id]);
  expect(await matches()).toHaveLength(0);
  await request(app).post('/matches/confirm').set('Authorization', b.auth).send(pair).expect(404);
  const saved = await request(app)
    .post('/rides')
    .set('Authorization', b.auth)
    .send({ ...ride, type: 'request' })
    .expect(201);
  expect(saved.body.data.womenOnly).toBe(true);
  await pool.query('INSERT INTO safety.safety_preferences(user_id,women_only) VALUES ($1,true)', [a.id]);
  expect(await matches()).toHaveLength(1);
  await request(app).post('/matches/confirm').set('Authorization', unknown.auth).send(pair).expect(404);
  await request(app).post('/matches/confirm').set('Authorization', a.auth).send(pair).expect(200);
});
