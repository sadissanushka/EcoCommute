# Module 4 manual testing guide

Use a disposable database and synthetic accounts. Never set a real SMTP host for this guide.

## Start

```bash
cd EcoCommute
cp .env.example .env
# Set NODE_ENV=test, SMTP_HOST empty, and disposable JWT/DB credentials
npm --prefix infra/migrations run migrate:up
npm --prefix services/safety run lint
npm --prefix services/safety run build
npm --prefix services/routing-engine run lint
npm --prefix services/routing-engine run build
npm --prefix apps/commuter-mobile-app run build
npm --prefix apps/dashboards run build
```

For Docker, use `docker compose up --build`. The development ports are gateway 18080, commuter 5173, safety 14400 and dashboard 3005. The migration runner is safe to use against an upgrade database. It has been checked with rollback and reapplication. Do not remove the PostGIS volume.

## Automated evidence

The isolated PostGIS test database used `NODE_ENV=test`, SMTP memory mode and synthetic data.

- Safety: 56 tests passed across 8 suites.
- Routing: 43 tests passed across 9 suites.
- Commuter build passed.
- Dashboard Next build passed.
- Safety, routing, auth, booking and wallet TypeScript builds passed.
- Compose configuration validation passed.
- Fresh schema initialization and migration-only initialization passed.
- The gateway has no Jest test files. Its TypeScript lint/build passed.
- The browser smoke test passed the admin dashboard, real-time admin events, duplicate incident protection, Leaflet map, acknowledgement, resolution, reconnect, intentional 503 retry, severe driver telemetry, automatic SOS, recovery and preference save/reload. A later match confirmation click encountered a stale React row during the synthetic run. The response-order guard in `RideMatching` now ignores older match responses. Rerun the match portion when the local browser environment is available.

The safety integration tests include a forced database failure after an automatic SOS insert. They verify rollback, no durable incident, replay of the same GPS fix and one subsequent persisted SOS. Tests assert that the mailer remains in memory mode and use synthetic contact addresses.

## Feature 1

1. Log in as the seeded driver and join a current trip.
2. Send location fixes with ISO `recordedAt`, real `accuracy`, and coordinates on the planned line. Confirm no warning.
3. Send three fixes 250 m or farther from the corridor. Confirm a warning appears in Live Tracking, the admin table and `safety.anomaly_log`.
4. Send six qualifying mild fixes or four fixes at least 400 m from the line. Confirm an admin alert.
5. Send three fixes at least 1,000 m from the route. Confirm one automatic SOS with one database ID and one admin notification.
6. Repeat the same timestamp concurrently. Confirm no second SOS or email.
7. Send two normal fixes. Confirm the deviation clears while the SOS remains open until acknowledged and resolved.
8. Send accuracy above 100 m. Confirm it is ignored.
9. Send `simulated:true` or `demo:true` through a socket. Confirm `DEMO_DISABLED` and no emergency event.
10. Stop the database during a test request. Confirm the client receives a persistence error and no success event.

## Feature 2

1. Sign in as a verified admin and open Safety & Emergencies.
2. Confirm the connection indicator reaches Connected and cards use REST data.
3. Trigger manual SOS from another tab. Confirm the row, card and admin WebSocket toast update.
4. Disconnect the socket, create an incident, reconnect and confirm the REST snapshot restores it.
5. Open an incident. Confirm the route, latest location, incident and deviation markers are shown when authorized.
6. Acknowledge it, enter at least three resolution characters, confirm the dialog and resolve it.
7. Try a different company token. Confirm HTTP 403 and no private location data.
8. Test empty filters, invalid dates, a trip search, a deliberate network failure and Retry.

## Feature 3

1. Open Settings as a verified eligible account and inspect the Safety Preferences section.
2. Toggle Women-only and reload. Confirm the saved value remains.
3. Save with a simulated network failure. Confirm the UI reports unsaved state and offers Retry.
4. Confirm emergency contact columns remain unchanged after the upsert.
5. Publish an unrestricted offer and request. A saved restriction should be applied in the response.
6. Search matches with a restricted account. An incompatible candidate must be absent.
7. Change the preference after search and attempt confirmation. Confirmation must recheck and reject an incompatible pair.
8. Confirm a compatible pair. Verify a real carpool trip ID, participants and PostGIS route boundary are created.
9. Use an account with missing or non-female eligibility and attempt to enable the setting. Confirm HTTP 403 with no inferred gender.

## API examples

Every endpoint requires a verified bearer token unless stated otherwise. Admin endpoints require the same company as the incident.

- `GET /safety/preferences` returns `{ womenOnly, eligible }`.
- `PUT /safety/preferences` accepts `{ womenOnly: boolean }`.
- `GET /safety/anomalies` and `/safety/anomalies/:tripId` accept `limit`, `offset`, `level`, `from`, `to` and authorized `tripId`.
- `GET /safety/admin/incidents` accepts `status`, `trigger`, `tripId`, `from`, `to`, `limit`, `offset` and `key`.
- `POST /sos` accepts optional `tripId`, paired coordinates and a note.
- `POST /sos/:id/ack` is admin-only. `POST /sos/:id/resolve` accepts `{ note }` with 3–1,000 trimmed characters.
- `POST /safety/shuttles/:id` resolves a booking shuttle into the company-scoped core tracking trip.
- `POST /rides` accepts `type`, origin, destination, optional seats and optional per-ride women-only intent. The account preference is authoritative.
- `GET /matches` lists authorized candidates. `POST /matches/confirm` rechecks eligibility, seats and company before committing the match.

The generated Postman collection contains the safety lifecycle, preferences, anomaly, monitoring and matching requests. The OpenAPI file documents the Module 4 routes and examples.
