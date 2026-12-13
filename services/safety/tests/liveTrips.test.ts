import request from 'supertest';
import { app } from '../src/server';
import { pool } from '../src/db/pool';
import { config } from '../src/config';
import { USERS, createCarpoolTrip, deleteTrips, tokenFor } from './helpers';

/** GET /safety/admin/live-trips: the Safety Center fleet map feed, against the real database. */
describe('Safety Center live trips', () => {
  let liveTrip: number;
  let silentTrip: number;
  const get = (token: string) => request(app).get('/safety/admin/live-trips').set('Authorization', `Bearer ${token}`);
  const admin = tokenFor(USERS.admin);

  const fix = (tripId: number, userId: number, secondsAgo: number, lng: number, lat: number) =>
    pool.query(
      `INSERT INTO safety.tracking_points (trip_id, user_id, geom, speed_mps, accuracy_m, recorded_at)
       VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326), 9.5, 5, now() - make_interval(secs => $5))`,
      [tripId, userId, lng, lat, secondsAgo]
    );

  beforeAll(async () => {
    liveTrip = await createCarpoolTrip();
    silentTrip = await createCarpoolTrip();
    await fix(liveTrip, USERS.driver.id, 60, 79.95, 6.9);
    await fix(liveTrip, USERS.driver.id, 5, 79.9547, 6.9042); // latest driver fix
    await fix(liveTrip, USERS.rider.id, 1, 79.0, 6.0); // rider fixes do not position a driven trip
    await fix(silentTrip, USERS.driver.id, config.signalLostSec + 30, 79.9234, 6.8996);
  });

  afterAll(async () => {
    await deleteTrips(liveTrip, silentTrip);
    await pool.end();
  });

  it('is for company admins only', async () => {
    expect((await request(app).get('/safety/admin/live-trips')).status).toBe(401);
    expect((await get(tokenFor(USERS.rider))).status).toBe(403);
  });

  it('positions each active trip at the latest fix of its tracked stream and flags silent ones', async () => {
    const res = await get(admin);
    expect(res.status).toBe(200);
    const live = res.body.trips.find((t: any) => t.tripId === liveTrip);
    const silent = res.body.trips.find((t: any) => t.tripId === silentTrip);
    expect(live).toMatchObject({
      kind: 'carpool',
      stale: false,
      hasCorridor: false,
      position: { userId: USERS.driver.id, lat: 6.9042, lng: 79.9547 },
    });
    expect(live.position.speedMps).toBeCloseTo(9.5);
    expect(live.silentSec).toBeLessThan(config.signalLostSec);
    expect(silent.stale).toBe(true);
    expect(res.body.signalLostSec).toBe(config.signalLostSec);
  });

  it('drops completed trips and hides other companies', async () => {
    await pool.query(`UPDATE core.trips SET status = 'completed' WHERE id = $1`, [silentTrip]);
    const ids = (await get(admin)).body.trips.map((t: any) => t.tripId);
    expect(ids).toContain(liveTrip);
    expect(ids).not.toContain(silentTrip);

    const otherCompany = (await get(tokenFor(USERS.admin, 999_999))).body.trips.map((t: any) => t.tripId);
    expect(otherCompany).not.toContain(liveTrip);
  });
});
