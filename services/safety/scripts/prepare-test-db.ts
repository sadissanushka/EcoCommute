/**
 * Starts the disposable test PostGIS (docker-compose.test.yml, host port 5433) and brings it to
 * the schema + data the safety integration tests need:
 *   1. infra/migrations  (core, booking, safety incl. the shuttle-link migration, wallet, analytics)
 *   2. docker/initdb.sql (adds auth.credentials, which is not in the migration pipeline yet)
 *   3. docker/seed.sql   (Sysco LABS users, shuttle trips, corridors) - skipped if already loaded
 * This is the same order CI uses. SQL files are piped into psql inside the container, so no host
 * psql install is needed. Safe to re-run.
 *
 * Usage: npm run test:db:up
 */
import { spawnSync, SpawnSyncOptions } from 'child_process';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

const SAFETY_DIR = path.resolve(__dirname, '..');
const ROOT = path.resolve(SAFETY_DIR, '../..');
const COMPOSE = ['compose', '-f', path.join(ROOT, 'docker-compose.test.yml')];
const PSQL = [...COMPOSE, 'exec', '-T', 'postgis-test', 'psql', '-U', 'postgres', '-d', 'corporate_shuttle', '-v', 'ON_ERROR_STOP=1', '-q'];

dotenv.config({ path: path.join(SAFETY_DIR, '.env.test') });
const databaseUrl = process.env.DATABASE_URL!;

function run(cmd: string, args: string[], opts: SpawnSyncOptions = {}): string {
  const res = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32', ...opts });
  if (res.status !== 0) {
    if (res.stdout) process.stdout.write(String(res.stdout));
    if (res.stderr) process.stderr.write(String(res.stderr));
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
  return String(res.stdout ?? '');
}

function step(label: string) {
  console.log(`\n▶ ${label}`);
}

step('Starting test PostGIS (docker-compose.test.yml, host port 5433)');
run('docker', [...COMPOSE, 'up', '-d', '--wait'], { stdio: 'inherit' });

step(`Applying migrations to ${databaseUrl.replace(/:[^:@/]+@/, ':***@')}`);
const migrationsDir = path.join(ROOT, 'infra/migrations');
if (!fs.existsSync(path.join(migrationsDir, 'node_modules'))) {
  run('npm', ['ci'], { cwd: migrationsDir, stdio: 'inherit' });
}
run('npm', ['run', '-s', 'migrate:up'], { cwd: migrationsDir, stdio: 'inherit', env: { ...process.env, DATABASE_URL: databaseUrl } });

step('Applying docker/initdb.sql (auth schema not yet covered by migrations)');
run('docker', PSQL, { input: fs.readFileSync(path.join(ROOT, 'docker/initdb.sql'), 'utf8') });

const seeded = run('docker', [...PSQL, '-tAc', 'SELECT count(*) FROM booking.shuttle_trips WHERE id = 1']).trim();
if (seeded === '1') {
  step('docker/seed.sql already loaded - skipping (npm run test:db:down for a clean database)');
} else {
  step('Loading docker/seed.sql');
  run('docker', PSQL, { input: fs.readFileSync(path.join(ROOT, 'docker/seed.sql'), 'utf8') });
}

console.log('\n✔ Test database ready. Run: npm test');
