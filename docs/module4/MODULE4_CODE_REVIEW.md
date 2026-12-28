# Module 4 code review

**EcoCommute · Group 05 · Stack Kings · Amaraweera MTP (244015X)**

Start with a single example. A driver sends three accurate fixes over a kilometre from the line saved for the trip. The third fix, detector state, transition and SOS commit together. Two subsequent normal fixes clear the route warning. A person still needs to resolve the SOS. This distinction prevents GPS recovery from being mistaken for evidence that a passenger is safe.

[Testing and deployment guide](MODULE4_TESTING_GUIDE.md) · [OpenAPI](../openapi/openapi.yaml) · [Postman](../../postman/EcoCommute_Endpoint_Verification.postman_collection.json)

## Architecture

The React commuter client and Next.js dashboard use the existing Express gateway. Its existing prefixes include `/safety`, `/sos`, `/rides` and `/matches` and their `/api/v1` forms. The auth service signs JWTs. Safety verifies HS256 and corporate verification, issues one-use tickets and handles the separate WebSocket upgrade at `/ws`. PostgreSQL stores durable state. PostGIS provides spatial types. The routing engine reads the safety preference directly through the shared PostgreSQL contract.

Booking and core trip sequences are independent. In the seed, booking shuttle 2 and core carpool 2 are different trips. The commuter passes a booking ID to `resolveShuttle`. It locks the shuttle, checks company and assignment, confirmed or boarded booking, existing participation or admin rights, and reuses or creates the core shuttle link. A legacy same-ID shuttle can be linked when company and driver agree. All tracking messages then use the returned core ID. Without a published line the system can show the last position but skips detection. Joining stops with straight lines could generate false emergencies on curved roads.

## GPS and emergencies

~~~mermaid
sequenceDiagram
  participant D as Driver
  participant S as Safety
  participant DB as PostgreSQL
  participant R as Trip members
  participant A as Company admins
  D->>S: POST /safety/ticket with JWT
  S-->>D: Single-use ticket
  D->>S: Upgrade /ws and join core trip
  S->>DB: Verify membership and load corridor
  D->>S: location with fix time and accuracy
  S->>DB: BEGIN and lock trip
  S->>DB: Insert newer fix and load saved counters
  S->>S: Find distance and evaluate detector
  opt State changed
    opt Entered AUTO_SOS
      S->>DB: Lock incident key and reuse or insert SOS
    end
    S->>DB: Insert anomaly with transition details
  end
  S->>DB: COMMIT
  S-->>R: Location and any transition or incident
  S-->>A: Company event with real IDs
  opt Newly created incident and configured contact
    S->>S: Request email after commit
  end
~~~

`ActiveDriverNavigation` and `LiveTracking` keep the device timestamp and accuracy. Speed travels in metres per second and the UI converts to km/h. Zod requires finite in-range coordinates, nonnegative accuracy and an ISO timestamp for a location. The handler also checks room membership and publishing rights. A normal employee can report an SOS without permission to publish vehicle telemetry.

`ingest` ignores fixes older than 120 seconds, more than 10 seconds in the future, above 100 m reported accuracy, or no newer than the last accepted trip fix. The first two time limits are implementation choices. Each accepted fix has its own transaction so a failed incident cannot leave counters or an accepted timestamp ahead of the durable record. This replaces deferred GPS batching at the cost of more database writes.

`pointToRouteDistanceMeters` projects onto line segments and clamps the projected point to each segment. The minimum distance goes to `TripDetectorStateMachine.processPoint`. The thresholds live in `DEFAULT_DETECTOR_CONFIG`.

| Input | Result |
|---|---|
| Below 250 m | Normal point. Two such points reset the original ladder. |
| 250 m or more | Increment mild count. Three qualifying points give WARNING. |
| Six mild points or four or more mild with current distance at least 400 m | ADMIN_ALERT unless already at SOS |
| 1,000 m or more | Also increments severe count. Three qualifying severe points take priority and can go directly to AUTO_SOS. |
| One normal point | Preserves existing hysteresis. Counters clear on the second consecutive normal fix. |

~~~ts
const transition = detector.processPoint(distanceM, accuracy);
// Save the counters even when there is no transition.
if (transition.previousState === transition.currentState) return { distanceM };
~~~

`safety.route_boundaries.detector_state` holds the last transition object including all three counts. `anomaly_log.details` includes the previous and current states, counts, accuracy, fix timestamp and any related SOS ID. Its separate `created_at` is database time. A recovery uses the new allowed level `normal`.

~~~sql
-- The first coordinate is longitude. SRID 4326 identifies WGS84.
SELECT ST_SetSRID(ST_MakePoint($1, $2), 4326);
-- The lock is released on commit or rollback.
SELECT pg_advisory_xact_lock($1::bigint);
~~~

`SosService.record` takes the database client already inside a transaction. Automatic reports use a negative trip lock key. Manual reports use a positive reporter key and compare the nullable trip with `IS NOT DISTINCT FROM`. Active means open or acknowledged. Automatic reports deduplicate across publishers for the same trip. A distinct manual report can coexist with an automatic report. Earlier duplicate rows remain intact. All writers must use this service for that locking convention to work.

`triggerSos` wraps manual recording. `publish` sends only after commit. A reused incident has the same ID and causes no new email. `changeStatus` uses an UPDATE restricted by status and company or reporter, with RETURNING. The dashboard preserves the initial note and shows resolution notes separately. An insertion failure rolls back and returns HTTP 503 or a socket error. A mail failure after commit leaves the SOS visible. No automatic police, ambulance or SMS integration exists.

## Admin monitoring

~~~mermaid
sequenceDiagram
  participant A as Admin A
  participant S as Safety
  participant B as Admin B
  A->>S: Obtain ticket and upgrade
  S->>S: Validate current admin and join company room
  A->>S: GET /safety/admin/incidents
  S-->>A: Summary and filtered page
  B->>S: POST /sos/42/ack
  S-->>A: sos_acknowledged
  A->>S: Reload snapshot and selected detail
  Note over A,S: After disconnect use a new ticket
  A->>S: Reconnect and reload current snapshot
~~~

`SafetyPage` uses `useState` for filters, page offset, selected item, notes and errors. Its effects ignore responses after a filter or selection changes. `useMonitor` stores the latest callbacks in a ref, avoiding a new socket per render. Retry starts at one second and caps at 30 seconds. Successful connection always reloads REST data. A refresh replaces the list, so repeated messages cannot append duplicates. A selected trip's location updates the map. Next dynamically imports Leaflet with server rendering disabled because Leaflet needs the browser DOM.

`monitoring.ts` uses SQL `lead(id)` within each trip to distinguish a current deviation from an earlier step. A warning followed by an admin alert counts as one current admin alert. Recovery ends both. An automatic transition links to an SOS instead of adding a second emergency row. The first two cards count unresolved and open SOS records. Warnings and alerts count current trips. Resolved today counts SOS resolutions in Asia/Colombo. The cards cover the company regardless of table filters. Deviation rows follow detector state. Only SOS incidents have acknowledge and resolve actions.

| WebSocket input or output | Meaning |
|---|---|
| `join` → `joined` | Core trip ID, permitted room, route and connected location cache |
| `location` | Version 1 fix or broadcast including distance when available |
| `deviation` / `admin_alert` | Trip / company notification. Read `level` for warning, admin_alert, auto_sos or normal. Includes anomalyId. |
| `sos` / `sos_admin_alert` | New trip / company SOS with eventId and trigger |
| `sos_receipt` | Manual socket reporter receives the recorded or reused event ID |
| `sos_acknowledged` / `sos_resolved` | Both authorized audiences refresh status |
| `error` | Examples include INVALID_PAYLOAD, NOT_IN_ROOM, DEMO_DISABLED and PERSISTENCE_UNAVAILABLE |

The server verifies current company admin rights against core.users, checks trip access before joining, and rechecks permissions before delivery. A missing tenant never grants company-wide access. Ticket redemption deletes the ticket. The default TTL is 30 seconds. Legacy bearer subprotocol authentication remains supported. The two frontends request tickets. An expired dashboard session requires sign-in again.

## Account preference and matching

~~~mermaid
sequenceDiagram
  participant U as Commuter
  participant S as Safety
  participant DB as PostgreSQL
  participant M as Routing
  U->>S: PUT /safety/preferences with boolean
  S->>DB: Lock own verified account and upsert preference
  S-->>U: womenOnly and eligible
  U->>M: POST /rides
  M->>DB: Read account flag and eligibility
  M->>DB: Store effective restriction
  U->>M: GET /matches
  M->>DB: Refresh candidate profiles
  U->>M: POST /matches/confirm
  M->>DB: Lock users in ID order and reread preferences
  alt Incompatible or insufficient seats
    M->>DB: Roll back
  else Compatible
    M->>DB: Save match, seats, trip, participants and boundary
    M-->>U: Confirmed match and trip ID
  end
~~~

`useSafetyPreference` loads on mount, modal open and window focus. The controlled switch changes its saved value only after success. A failure displays a retry action. Both ride forms share the same per-ride control. A saved restriction locks it on. The server computes `saved || perRide` independently of the browser.

~~~sql
INSERT INTO safety.safety_preferences (user_id, women_only)
VALUES ($1, $2)
ON CONFLICT (user_id) DO UPDATE
SET women_only = excluded.women_only, updated_at = now();
~~~

Only the authenticated user's ID is used. Contact fields stay untouched. The existing model stores gender as text. The normalized value `female` qualifies. Corporate verification verifies the account, not gender. Missing or other values cannot enable a restriction or enter a restricted pair. No gender is guessed. A person can turn off an existing restriction. If a profile needs correction it must be updated through the organization's account process.

`eligibleSnapshot` uses one query for the group of users and excludes missing, unverified and different-company profiles. The original mutual opt-in test, seat limit, detour limit and ranking still apply. Both sides of a restricted pair must qualify and opt in. A new restriction immediately applies to future searches and confirmations, including older open rides. A ride published as restricted stays restricted after the account switch is turned off. Existing confirmations are left alone. Confirmation locks profiles in consistent order, rechecks safety and capacity, records a carpool and stores a real boundary. The client no longer submits shuttle ID 1.

## HTTP reference

All examples require a verified bearer JWT. Trip access means the trip's company admin, assigned driver, participant or eligible shuttle booking in the same company. IDs in examples are illustrative. The gateway also accepts `/safety/sos` aliases for the four SOS operations.

| Method and path | Scope | JSON body | Success example, abbreviated |
|---|---|---|---|
| `POST /safety/ticket` | Verified account | None | 201 `{"ticket":"uuid","expiresIn":30}` |
| `POST /safety/shuttles/{id}` | Booked rider, assigned driver, participant or company admin | None | 200 `{"tripId":1}` |
| `GET /safety/latest/{tripId}` | Trip access | None | 200 `{"tripId":1,"location":{"lat":6.9,"lng":79.95}}` |
| `GET /safety/corridor/{tripId}` | Trip access | None | 200 `{"tripId":1,"coordinates":[{"lat":6.9,"lng":79.95},{"lat":6.93,"lng":79.84}]}` |
| `GET /safety/anomalies` | Company admin or trip access with tripId | None | 200 `{"items":[{"id":"8","level":"warning","distance_m":312}],"limit":25,"offset":0}` |
| `GET /safety/anomalies/{tripId}` | Trip access | None | 200 `{"items":[{"id":"8","level":"warning","distance_m":312}],"limit":25,"offset":0}` |
| `GET /safety/admin/incidents` | Company admin | None | 200 `{"summary":{"active":1,"pending":1,"warnings":0,"alerts":0,"today":0},"items":[{"key":"sos-42","id":42,"trigger":"manual","status":"open","trip_id":1}]}` |
| `POST /sos` | Verified reporter, trip access if supplied | `{"tripId":1,"lat":6.9,"lng":79.95,"note":"Synthetic drill"}` | 201 `{"status":"success","event":{"id":42,"tripId":1,"status":"open","trigger":"manual"}}` |
| `GET /sos/active` | Company admin or own reports | None | 200 `{"count":1,"events":[{"id":42,"tripId":1,"status":"open","trigger":"manual"}]}` |
| `POST /sos/{id}/ack` | Company admin | None | 200 `{"status":"acknowledged","event":{"id":42,"status":"acknowledged"}}` |
| `POST /sos/{id}/resolve` | Company admin or reporter | `{"note":"Test completed"}` | 200 `{"status":"resolved","event":{"id":42,"status":"resolved"}}` |
| `GET /safety/preferences` | Own account | None | 200 `{"womenOnly":true,"eligible":true}` |
| `PUT /safety/preferences` | Own account | `{"womenOnly":true}` | 200 `{"womenOnly":true,"eligible":true}` |
| `GET /rides` | Verified company member | None | 200 `{"offers":[],"requests":[]}` |
| `POST /rides` | Verified company member | `{"type":"request","origin":{"lat":6.9,"lng":79.95},"destination":{"lat":6.93,"lng":79.84},"womenOnly":true,"seats":1}` | 201 `{"data":{"id":"request-db-9","womenOnly":true}}` |
| `GET /matches` | Ride owner | None | 200 `{"matchesCount":1,"matches":[{"offerId":"offer-db-8","requestId":"request-db-9"}]}` |
| `POST /matches` | One of the pair | `{"offer":{"origin":{"lat":6.9,"lng":79.95},"destination":{"lat":6.93,"lng":79.84},"womenOnly":true,"id":"o","userId":"10"},"request":{"origin":{"lat":6.9,"lng":79.95},"destination":{"lat":6.93,"lng":79.84},"womenOnly":true,"id":"r","userId":"7"}}` | 200 `{"matched":true,"match":{"offerId":"o","requestId":"r"}}` |
| `POST /matches/confirm` | One of the pair | `{"offerId":"offer-db-8","requestId":"request-db-9"}` | 200 `{"tripId":23,"match":{"offerId":"offer-db-8","requestId":"request-db-9","status":"confirmed"},"routeBoundaryPublished":true}` |

History and monitoring support `tripId`, UTC ISO `from` inclusive, `to` exclusive, `offset` and `limit` (default 25, maximum 100). History accepts `level`. Monitoring accepts `status=active|all|open|acknowledged|resolved`, `trigger=manual|auto_anomaly|deviation` and `key=sos-42` or `deviation-8` for a drawer lookup. Include `status=all` to see a resolved item. Coordinates can be absent. Provide both or neither on manual SOS. The incident note is optional up to 500 characters. Resolution needs 3–1,000 trimmed characters.

For rides, send `type=offer` or `request`. Use `GET /matches?rideId=request-db-9` for one of your rides. The API also supports `requestId`, `offerId` and `greedy=true`. Confirmation accepts an optional unused scheduled carpool ID owned by the offer driver. Omit it to create a trip. Errors include 400 for invalid input, 401 for invalid authentication, 403 for forbidden access or invalid status changes, 404 for unavailable or incompatible confirmations and 503 for unavailable persistence.

## 25 viva questions

1. **What is Module 4 responsible for?** Tracking vehicles, detecting route departures, recording emergencies and applying commuter safety settings.
2. **What is a GPS fix?** One device measurement with position, time and accuracy.
3. **Why measure the nearest segment?** A vehicle can be on a road but far from both endpoints.
4. **What does 4326 mean?** It identifies WGS84 coordinates expressed in degrees.
5. **Which coordinate comes first?** Longitude is X. Latitude is Y.
6. **Why ignore accuracy above 100 m?** Uncertain fixes could cause false escalation.
7. **What is hysteresis?** Recovery needs two qualifying normal points to avoid rapid switching.
8. **Can SOS skip warning?** Yes. Three severe points take priority.
9. **Why save counters?** Another socket or a restarted service should continue the same incident.
10. **Why store JSONB?** It preserves the detailed detector decision while common filters use typed columns.
11. **What does a transaction protect?** A fix, counters, anomaly and automatic incident either commit together or roll back.
12. **Why lock a trip?** Concurrent requests must compare against the latest committed timestamp.
13. **What is idempotency?** Repeating the same report returns an existing active incident without duplicating its effects.
14. **Why email after commit?** SMTP cannot roll back, and waiting on it would hold database locks.
15. **What if SMTP fails?** The saved incident remains actionable. Delivery is best effort.
16. **Why use a ticket?** It is short-lived, single-use and avoids a long-lived JWT in the URL.
17. **How are companies isolated?** Verified identity supplies company scope and SQL and room authorization enforce it.
18. **What happens after reconnect?** A fresh ticket opens the connection and the UI requests a new snapshot.
19. **Why use a React ref?** It lets the socket read the latest callback without restarting the connection.
20. **Why load Leaflet dynamically?** The server cannot provide Leaflet's browser DOM.
21. **How do contacts survive a save?** The conflict update changes only the flag and timestamp.
22. **Why recheck at confirmation?** Preferences and available seats can change after ranking.
23. **Can the client send false to bypass a saved preference?** No. The server combines the flags with OR.
24. **How do you prove rollback?** The integration test forces a database error after insertion, checks no incident remains and retries the same timestamp.
25. **What happens without a boundary?** Tracking continues with unknown deviation distance and no automatic escalation.

## Live modification practice

- Change the accelerated rule to five fixes in a practice branch. Edit `acceleratedCount`, then check the fourth and fifth fixes at exactly 400 m.
- Add an acknowledged-only view by setting the dashboard's initial status to `acknowledged`. Verify company totals stay unchanged.
- Raise the note minimum to five. Update Zod, the drawer control, API schema and the boundary tests together.
- Show the number of severe points by reading `details.consecutiveSevere` from the authorized history response.
- Explain how to add a reliable email worker. Store an outbox record in the SOS transaction and deduplicate delivery by event ID. The current implementation does not include that worker.

## Test evidence and limits

See the [testing guide](MODULE4_TESTING_GUIDE.md) for commands, observed results, limitations and a demonstration script. The [file inventory](FILES.md) maps each change to its purpose.
