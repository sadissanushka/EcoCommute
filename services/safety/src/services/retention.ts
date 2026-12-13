import { pool } from '../db/pool';
import { config } from '../config';

/**
 * Location-data retention: raw GPS fixes older than TRACKING_RETENTION_DAYS are deleted.
 * Anomaly and SOS records (with their single incident point) are kept as the safety audit trail.
 */
export async function purgeExpiredTrackingPoints(): Promise<number> {
  const res = await pool.query(
    `DELETE FROM safety.tracking_points WHERE recorded_at < now() - make_interval(days => $1)`,
    [config.trackingRetentionDays]
  );
  return res.rowCount ?? 0;
}

export function startRetentionSweep(): NodeJS.Timeout {
  const run = () =>
    purgeExpiredTrackingPoints()
      .then((n) => n > 0 && console.log(`[Retention] Purged ${n} GPS points older than ${config.trackingRetentionDays} days`))
      .catch((err) => console.error('[Retention] Sweep failed:', err.message));
  run();
  const t = setInterval(run, config.retentionSweepIntervalMs);
  t.unref();
  return t;
}
