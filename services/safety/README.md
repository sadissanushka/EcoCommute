# Safety & Real-time Tracking Service (Module 4)

WebSocket live tracking, route-deviation / stall / trip-end detection, SOS and corporate email OTP.
Owner: Amaraweera MTP (244015X). Wire protocol: [docs/websocket-protocol-v1.md](../../docs/websocket-protocol-v1.md).

## Running safety tests locally

The OTP, SOS, WebSocket and health suites are integration tests against a real PostGIS database.
They use a disposable test database from [`docker-compose.test.yml`](../../docker-compose.test.yml)
on host port **5433**, so they never touch the dev `postgis` container, and a Postgres installed on
your machine (which usually owns `localhost:5432`) can't intercept them. Jest picks the connection up
from [`.env.test`](.env.test) automatically.

Requirements: Docker running, Node 20+.

```bash
cd services/safety
npm ci

# Start the test PostGIS on :5433, apply infra/migrations, docker/initdb.sql and docker/seed.sql
npm run test:db:up

# Run all 7 suites (56 tests)
npm test

# Stop it (data is in tmpfs, so the next test:db:up starts from a clean database)
npm run test:db:down
```

Notes:
- `npm run test:db:up` is safe to re-run; it skips the seed if it is already loaded.
- The detector, movement-detector and synthetic-trace suites need no database; run just those with
  `npx jest detector movementDetector syntheticTraces`.
- A `DATABASE_URL` already set in your shell (or in CI) overrides `.env.test`. Unset it if tests
  connect somewhere unexpected.
- Failures like `role "postgres" does not exist` mean the tests reached a non-Docker Postgres:
  check `DATABASE_URL` and that `npm run test:db:up` succeeded.
