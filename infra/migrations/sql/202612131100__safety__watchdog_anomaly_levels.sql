-- Migration: 202612131100__safety__watchdog_anomaly_levels.sql
-- Schema: safety
-- Author: Amaraweera MTP (244015X)
-- Description: Trip watchdog (Module 4). Adds the anomaly levels raised by the periodic watchdog
--              sweep: 'signal_lost' / 'signal_restored' (the tracked GPS stream went silent / came
--              back) and 'overdue' (a tracked trip is still not at its terminus well past its planned
--              arrival). Also indexes tracking_points.recorded_at, which the watchdog and the
--              retention sweep both filter on.

-- >>> UP >>>
ALTER TABLE safety.anomaly_log DROP CONSTRAINT IF EXISTS anomaly_log_level_check;
ALTER TABLE safety.anomaly_log ADD CONSTRAINT anomaly_log_level_check CHECK (level IN (
  'warning', 'admin_alert', 'auto_sos', 'stall', 'trip_end',
  'signal_lost', 'signal_restored', 'overdue'
));

CREATE INDEX IF NOT EXISTS idx_tracking_points_recorded ON safety.tracking_points (recorded_at);

-- >>> DOWN >>>
DROP INDEX IF EXISTS safety.idx_tracking_points_recorded;
-- Watchdog rows cannot satisfy the original constraint, so they are removed on rollback.
DELETE FROM safety.anomaly_log WHERE level IN ('signal_lost', 'signal_restored', 'overdue');
ALTER TABLE safety.anomaly_log DROP CONSTRAINT IF EXISTS anomaly_log_level_check;
ALTER TABLE safety.anomaly_log ADD CONSTRAINT anomaly_log_level_check CHECK (level IN (
  'warning', 'admin_alert', 'auto_sos', 'stall', 'trip_end'
));
