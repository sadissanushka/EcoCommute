import { pool } from '../src/db/pool';
import { config } from '../src/config';
import { roomManager } from '../src/websocket/rooms';
import { publishCorridor } from '../src/services/corridorService';
import { resolveShuttleTrip } from '../src/services/tripRegistry';
import { runWatchdogSweep } from '../src/services/watchdog';
import { COMPANY_ID, CORRIDOR, USERS, createCarpoolTrip, deleteTrips } from './helpers';

/**
 * Watchdog sweep against the real database. Each sweep is scoped to this file's trips so the
 * shared test database's seeded trips are never touched. Times are explicit (`now`) so the
 * thresholds are exercised exactly.
 */

const T0 = Date.now();
const at = (offsetSec: number) => new Date(T0 + offsetSec * 1000);

async function addFix(tripId: number, userId: number, offsetSec: number, lng = 79.9547, lat = 6.9042) {
  await pool.query(
    `INSERT INTO safety.tracking_points (trip_id, user_id, geom, accuracy_m, recorded_at)
     VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326), 5, $5)`,
    [tripId, userId, lng, lat, at(offsetSec)]
  );
}

const levels = (evs: { level: string }[]) => evs.map((e) => e.level);

describe('trip watchdog: signal lost / restored', () => {
  let tripId: number;
  const broadcasts: { room: string; msg: any }[] = [];

  beforeAll(async () => {
    jest.spyOn(roomManager, 'broadcastToRoom').mockImplementation((room, msg) => {
      broadcasts.push({ room, msg });
    });
    tripId = await createCarpoolTrip();
  });

  afterAll(async () => {
    await deleteTrips(tripId);
    jest.restoreAllMocks();
  });

  it('stays quiet while the tracked stream is fresh', async () => {
    await addFix(tripId, USERS.driver.id, -30);
    expect(await runWatchdogSweep({ now: at(0), tripIds: [tripId] })).toEqual([]);
  });

  it('raises signal_lost once when the driver stream goes silent, even if a rider keeps sending', async () => {
    await addFix(tripId, USERS.rider.id, config.signalLostSec + 50); // rider is not the tracked stream
    const now = at(config.signalLostSec + 60);
    const evs = await runWatchdogSweep({ now, tripIds: [tripId] });
    expect(levels(evs)).toEqual(['signal_lost']);
    expect(evs[0]).toMatchObject({ tripId, userId: USERS.driver.id, companyId: COMPANY_ID, lat: 6.9042, lng: 79.9547 });
    expect(evs[0].details.silentSec).toBe(config.signalLostSec + 90);

    const row = await pool.query(`SELECT level FROM safety.anomaly_log WHERE id = $1`, [evs[0].anomalyId]);
    expect(row.rows[0].level).toBe('signal_lost');

    expect(broadcasts).toEqual(
      expect.arrayContaining([
        { room: `trip:${tripId}`, msg: expect.objectContaining({ type: 'anomaly', level: 'signal_lost', tripId }) },
        { room: `company-admins:${COMPANY_ID}`, msg: expect.objectContaining({ type: 'admin_alert', level: 'signal_lost' }) },
      ])
    );

    // Same silent gap, later sweep: not raised again.
    expect(await runWatchdogSweep({ now: at(config.signalLostSec + 600), tripIds: [tripId] })).toEqual([]);
  });

  it('logs signal_restored when the stream resumes, then can raise a new gap', async () => {
    await addFix(tripId, USERS.driver.id, 700);
    const evs = await runWatchdogSweep({ now: at(710), tripIds: [tripId] });
    expect(levels(evs)).toEqual(['signal_restored']);
    expect(evs[0].details.gapSec).toBe(730); // last fix at -30 s, resumed at +700 s
    expect(await runWatchdogSweep({ now: at(720), tripIds: [tripId] })).toEqual([]);

    const evs2 = await runWatchdogSweep({ now: at(700 + config.signalLostSec + 1), tripIds: [tripId] });
    expect(levels(evs2)).toEqual(['signal_lost']);
  });

  it('ignores completed trips', async () => {
    await pool.query(`UPDATE core.trips SET status = 'completed' WHERE id = $1`, [tripId]);
    expect(await runWatchdogSweep({ now: at(5000), tripIds: [tripId] })).toEqual([]);
  });

  it('on a driverless trip any participant keeps the stream alive', async () => {
    const res = await pool.query(
      `INSERT INTO core.trips (kind, company_id, status) VALUES ('carpool', $1, 'in_progress') RETURNING id`,
      [COMPANY_ID]
    );
    const driverless = Number(res.rows[0].id);
    try {
      await addFix(driverless, USERS.rider.id, -10);
      expect(await runWatchdogSweep({ now: at(0), tripIds: [driverless] })).toEqual([]);
      const evs = await runWatchdogSweep({ now: at(config.signalLostSec + 1), tripIds: [driverless] });
      expect(evs).toHaveLength(1);
      expect(evs[0].userId).toBe(USERS.rider.id);
    } finally {
      await deleteTrips(driverless);
    }
  });

  it('skips the sweep while another instance holds the lock', async () => {
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(4400001)');
      await pool.query(`UPDATE core.trips SET status = 'in_progress' WHERE id = $1`, [tripId]);
      expect(await runWatchdogSweep({ now: at(9000), tripIds: [tripId] })).toEqual([]);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });
});

describe('trip watchdog: overdue shuttle trips', () => {
  let shuttleTripId: number;
  let coreTripId: number;
  let driverUserId: number;

  beforeAll(async () => {
    jest.spyOn(roomManager, 'broadcastToRoom').mockImplementation(() => undefined);
    // Real shuttle trip (cloned from seeded trip 1) that was due 30 minutes ago.
    const st = await pool.query(
      `INSERT INTO booking.shuttle_trips (route_id, vehicle_id, driver_id, depart_at, arrive_at, booking_cutoff_at)
       SELECT route_id, vehicle_id, driver_id, $1::timestamptz - interval '90 minutes', $1::timestamptz - interval '30 minutes',
              $1::timestamptz - interval '2 hours'
       FROM booking.shuttle_trips WHERE id = 1
       RETURNING id`,
      [at(0)]
    );
    shuttleTripId = Number(st.rows[0].id);
    const trip = (await resolveShuttleTrip(shuttleTripId))!;
    coreTripId = trip.id;
    driverUserId = trip.driverUserId!;
    await addFix(coreTripId, driverUserId, -20);
  });

  afterAll(async () => {
    await deleteTrips(coreTripId);
    await pool.query(`DELETE FROM booking.shuttle_trips WHERE id = $1`, [shuttleTripId]);
    jest.restoreAllMocks();
    await pool.end();
  });

  it('does not call a trip overdue when no corridor is published (arrival is undetectable)', async () => {
    expect(await runWatchdogSweep({ now: at(0), tripIds: [coreTripId] })).toEqual([]);
  });

  it('raises overdue once, past planned arrival + grace, for a tracked trip with a corridor', async () => {
    await publishCorridor({ tripId: coreTripId, coordinates: CORRIDOR });
    const evs = await runWatchdogSweep({ now: at(0), tripIds: [coreTripId] });
    expect(levels(evs)).toEqual(['overdue']);
    expect(evs[0]).toMatchObject({ tripId: coreTripId, userId: driverUserId });
    expect(evs[0].details.overdueMin).toBe(30);
    expect(await runWatchdogSweep({ now: at(600), tripIds: [coreTripId] })).toEqual([]);
  });

  it('a silent stream past planned arrival is reported as overdue, not as signal lost', async () => {
    // Last fix is 20 s before T0; at T0 + 10 min it is silent, but the trip is already overdue.
    expect(await runWatchdogSweep({ now: at(600), tripIds: [coreTripId] })).toEqual([]);
  });

  it('is not raised when the trip completed', async () => {
    await pool.query(`DELETE FROM safety.anomaly_log WHERE trip_id = $1`, [coreTripId]);
    await pool.query(`UPDATE booking.shuttle_trips SET status = 'completed' WHERE id = $1`, [shuttleTripId]);
    expect(await runWatchdogSweep({ now: at(0), tripIds: [coreTripId] })).toEqual([]);
  });
});
