import { server } from './server';
import { config } from './config';
import { pool } from './db/pool';
import { gpsBuffer } from './websocket/gpsIngestion';
import { startRetentionSweep } from './services/retention';
import { startWatchdog } from './services/watchdog';

server.listen(config.port, () => {
  console.log(`[SafetyService] HTTP & WebSocket Server running on port ${config.port} (${config.nodeEnv})`);
  console.log(`[SafetyService] WS endpoint: ws://localhost:${config.port}/ws`);
  startRetentionSweep();
  startWatchdog();
});

const gracefulShutdown = async () => {
  console.log('[SafetyService] Shutting down gracefully...');
  server.close(async () => {
    gpsBuffer.stop();
    await gpsBuffer.flush();
    await pool.end();
    console.log('[SafetyService] PostgreSQL pool closed. Process terminated.');
    process.exit(0);
  });
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
