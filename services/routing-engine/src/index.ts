import dotenv from 'dotenv';
import { RoadGraph } from './graph/graph.js';
import { pool } from './graph/db.js';
import { createServer } from './api/server.js';

dotenv.config();

const PORT = parseInt(process.env.PORT || '3000', 10);

async function waitForDatabase(maxAttempts = 30, delayMs = 2000): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await pool.query('SELECT 1');
      console.log(`[DB] Connected to PostgreSQL/PostGIS (attempt ${attempt}/${maxAttempts}).`);
      return true;
    } catch (err: any) {
      const code = err?.code || '';
      console.warn(
        `[DB] Waiting for PostgreSQL (${attempt}/${maxAttempts}) [${code || err?.message || 'connecting'}]...`
      );
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  return false;
}

async function main() {
  console.log('--- Initializing Module 1: Routing Engine (Thisera WSSA - 244208R) ---');

  const graph = new RoadGraph();

  const isDbReady = await waitForDatabase();
  if (!isDbReady) {
    console.warn('[DB] PostgreSQL remained unreachable after retries.');
  }
  await graph.loadFromPostgres();

  const app = createServer(graph);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Routing engine listening on port ${PORT}`);
    console.log(`[Server] Road graph loaded: ${graph.nodeCount} nodes, ${graph.edgeCount} directed edges`);
    console.log(`[Server] Health check: http://localhost:${PORT}/health`);
  });
}

main().catch((err) => {
  console.error('[Fatal] Failed to start routing engine:', err);
  process.exit(1);
});
