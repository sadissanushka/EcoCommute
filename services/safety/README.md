# Safety & Real-time Tracking Service (Module 4)

WebSocket live tracking, route-deviation / stall / trip-end detection, a trip watchdog
(signal lost / overdue), SOS, and corporate email OTP.
Owner: Amaraweera MTP (244015X). Wire protocol: [docs/websocket-protocol-v1.md](../../docs/websocket-protocol-v1.md).

| | Dev (Compose) | Through nginx |
|---|---|---|
| REST | `http://localhost:18080` (gateway) or `:14400` direct | `https://<host>/api/v1/...` |
| WebSocket | `ws://localhost:14400/ws` (the gateway does not proxy WebSockets) | `wss://<host>/ws` |
| Health | `GET :14400/healthz` (liveness), `/readyz` (database) | — |

## Running it

```bash
docker compose up -d postgis safety-service      # or the whole stack
# or, from services/safety with a database at DATABASE_URL:
npm ci && npm run dev
```

Configuration is environment-only; every variable and its default is listed in
[`.env.example`](.env.example). Compose passes the same variables through, so a root `.env` can
override them. With `SMTP_HOST` empty, OTP and SOS emails are written to the service log instead of
being sent (fine for development, never for production).

## REST endpoints

Every route is mounted at both `/safety/...` and the bare path (`/otp`, `/sos`); through the gateway
both also work under `/api/v1/`. All except OTP and health need `Authorization: Bearer <access JWT>`.

| Method & path | Who | What |
|---|---|---|
| `POST /otp/request` | anyone | Email a 6-digit code to a registered corporate domain |
| `POST /otp/confirm` | anyone | Verify the code; marks `core.users.corporate_verified` |
| `POST /safety/ticket` | signed in | Single-use WebSocket ticket (fallback to the bearer subprotocol) |
| `GET /safety/corridor/:tripId`, `/corridor/shuttle/:id` | participant / admin | Planned corridor (PostGIS linestring) |
| `PUT /safety/corridor/:tripId` | admin | Publish or replace a corridor |
| `GET /safety/trips/:tripId/location`, `/track` | participant / admin | Latest fixes / recorded track |
| `GET`/`PUT /safety/preferences` | signed in | Women-only preference, emergency contact, trip sharing |
| `POST /safety/sos` | signed in | Raise an SOS (optional `tripId`, `lat`+`lng` together, `note`) |
| `GET /safety/sos/mine` | signed in | Caller's open SOS events |
| `GET /safety/sos/active` | admin | Company's open / acknowledged SOS |
| `POST /safety/sos/:id/ack`, `/:id/resolve` | admin | Acknowledge; resolve with a note |
| `GET /safety/anomalies` | admin | Detector and watchdog event log |
| `GET /safety/admin/live-trips` | admin | Trips that streamed a fix recently |

### Abuse limits on OTP
- **Per client IP:** 10 `/otp/request` and 30 `/otp/confirm` per 15 min. The IP is taken from
  `X-Forwarded-For` only when the hop is trusted (`TRUST_PROXY`, default: loopback and private
  networks, i.e. the gateway and nginx containers).
- **Per email:** 60 s between codes, 5 guesses per code, and 15 wrong guesses per rolling hour
  across all codes. After that the live code is burnt and no new one is issued until the hour
  rolls over (`429 OTP_GUESS_BUDGET_EXHAUSTED` with `Retry-After`).

## Tests

### Unit and integration (`npm test`)
The OTP, SOS, WebSocket, watchdog and health suites are integration tests against a real PostGIS
database. They use a disposable test database from
[`docker-compose.test.yml`](../../docker-compose.test.yml) on host port **5433**, so they never
touch the dev `postgis` container, and a Postgres installed on your machine (which usually owns
`localhost:5432`) can't intercept them. Jest picks the connection up from [`.env.test`](.env.test).

Requirements: Docker running, Node 20+.

```bash
cd services/safety
npm ci
npm run test:db:up     # test PostGIS on :5433 + infra/migrations, docker/initdb.sql, docker/seed.sql
npm test               # 12 suites, 102 tests
npm run test:db:down   # data is in tmpfs, so the next test:db:up starts clean
```

Notes:
- `npm run test:db:up` is safe to re-run; it skips the seed if it is already loaded.
- The detector, movement-detector, synthetic-trace and rate-limit suites need no database:
  `npx jest detector movementDetector syntheticTraces rateLimit`.
- A `DATABASE_URL` already set in your shell (or in CI) overrides `.env.test`. Unset it if tests
  connect somewhere unexpected.
- `role "postgres" does not exist` means the tests reached a non-Docker Postgres: check
  `DATABASE_URL` and that `npm run test:db:up` succeeded.

### End-to-end against the real stack
```bash
scripts/e2e/run-safety-e2e.sh          # from the repo root; KEEP_STACK=1 / NO_BUILD=1 optional
```
Builds and starts postgis, auth, booking, routing-engine, safety and the gateway on a throwaway
volume (`shuttle_postgis_e2e`; your dev data is never touched), then runs 22 checks through the
gateway and the WebSocket: sign-up → verification gate → OTP (code read from the service log) →
booking → driver-to-rider live location → 4401/4403 rejections → SOS raise, broadcast, ack and
resolve. It refuses to start while a `shuttle_*` stack is already running. CI runs it after the
unit tests.

Unit tests apply the migrations, so only this check catches a schema that exists in a migration but
not in `docker/initdb.sql` (which is all a fresh Compose database runs). **When you add a migration,
mirror it into `docker/initdb.sql`.**

## Known limitations

- **Single instance.** WebSocket rooms and the per-IP OTP limiter live in process memory. With
  more than one safety replica, a driver and rider on different replicas would not see each other
  (rooms would need a shared pub/sub such as Postgres `LISTEN/NOTIFY` or Redis), and the effective
  OTP limit becomes N × the configured value. The per-email guess budget, SOS de-duplication and
  the watchdog are database-backed and safe across replicas.
- **Deviation detection needs a published corridor.** Trips without a row in
  `safety.route_boundaries` get stall, trip-end, signal-lost and SOS, but no off-route alerts, and
  are never raised as overdue.
- **Emergency contacts are notified by email only.** The phone number is stored with the
  preferences, but no SMS is sent and the Safety Center does not show it yet.
- **Guess-budget lockout.** Anyone who knows a colleague's corporate email can spend that email's
  15 wrong guesses and block its verification for up to an hour; the per-IP limit only slows this.
  Tune with `OTP_EMAIL_GUESS_BUDGET` / `OTP_EMAIL_GUESS_WINDOW_MIN`.
- **`X-Forwarded-For` on a private LAN.** Private ranges are trusted so the gateway/nginx hop
  works; a client on the same private network could therefore spoof its IP to the OTP limiter. In
  production clients reach nginx from public addresses, which stops the trust chain.
- **Development secrets.** `JWT_SECRET` and `OTP_SECRET` fall back to fixed development values
  when unset. Set both in any shared or production environment.
- **Outside this module** (reported to the owners): the gateway's own global rate limiter keys on
  the socket address, so behind nginx all users share one 300/15 min budget; the wallet and
  analytics `/api/v1/...` routes are not rewritten by the gateway and 404 through nginx.
