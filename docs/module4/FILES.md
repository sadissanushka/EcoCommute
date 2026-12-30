# Module 4 file inventory

Core safety and persistence changes are in `services/safety/src/services/sosService.ts`, `services/safety/src/websocket/handler.ts`, `services/safety/src/websocket/gpsIngestion.ts`, `services/safety/src/websocket/rooms.ts`, `services/safety/src/routes/access.ts`, `routes/tracking.ts`, `routes/preferences.ts`, `routes/monitoring.ts`, `routes/sos.ts`, `routes/ticket.ts`, `services/shuttle.ts` and `db/transaction.ts`.

The migration is `infra/migrations/sql/202612280900__safety__incident_monitoring.sql`. Docker initialization and environment/build wiring are updated in `docker/initdb.sql`, `docker-compose.yml`, `.env.example`, both frontend Dockerfiles and nginx configs.

Matching enforcement is in `services/routing-engine/src/matching/eligibility.ts`, `matcher.ts` and `api/routes.ts`. Matching regression tests and safety integration tests are in the respective test directories.

The commuter safety preference component and live tracking updates are in `apps/commuter-mobile-app/src/components/SafetyPreferences.tsx`, `api/client.ts`, `pages/Settings.tsx`, `RideMatching.tsx`, `PublishRideModal.tsx`, `LiveTracking.tsx`, `ActiveDriverNavigation.tsx` and `EmergencySos.tsx`.

The admin page is `apps/dashboards/src/app/admin/safety/page.tsx`, with `IncidentMap.tsx`, `useMonitor.ts` and `apps/dashboards/src/lib/monitoring.ts`. Navigation and dashboard API behavior are in `DashboardLayout.tsx` and `lib/api.ts`.

Review material and browser automation are in this directory. API artifacts are `docs/openapi/openapi.yaml`, `postman/EcoCommute_Endpoint_Verification.postman_collection.json` and `scripts/generate_postman_collection.js`.
