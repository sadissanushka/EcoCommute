# Real-Time WebSocket Protocol Specification (v1.0)
### Module 4: Safety Layer + Real-time Tracking & Anomaly Detection
**Author:** Amaraweera MTP (244015X)  
**Standard:** RFC 6455 Custom WebSocket Architecture  
**Service Endpoint:** `wss://api.example.lk/ws` (proxied to `realtime:4400`)

---

## 1. Authentication & Handshake

WebSockets do not natively support custom HTTP headers in browser and React Native WebSocket APIs. To avoid leaking bearer tokens into standard access logs, two authentication mechanisms are supported:

### Option A: `Sec-WebSocket-Protocol` Header (Recommended)
Client passes the JWT within the subprotocol negotiation:
```http
GET /ws HTTP/1.1
Host: api.example.lk
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Version: 13
Sec-WebSocket-Protocol: access_token, bearer.<JWT_TOKEN>
```
The server validates the JWT signature and expiration during the HTTP `upgrade` event before calling `wss.handleUpgrade`.

### Option B: Ephemeral Single-Use Ticket (Fallback)
1. Client requests a ticket via REST API:
   `POST /api/safety/ticket` (authenticated via `Authorization: Bearer <token>`)
   Response: `{ "ticket": "uuid4", "expiresIn": 30 }`
2. Client connects with ticket in query string:
   `GET /ws?ticket=<uuid4> HTTP/1.1`
3. Server redeems and deletes the ticket immediately upon connection.

### Rejection Codes on Handshake
- Missing or invalid JWT / ticket: HTTP `401 Unauthorized`
- Expired token: HTTP `401 Unauthorized`

---

## 2. Room Model & Permissions
Connections are organized into isolated in-memory pub/sub rooms:
- **`trip:{tripId}`**: Active driver and verified riders of the trip.
- **`company-admins:{companyId}`**: Corporate admins and safety coordinators receiving broadcast alerts across all active company shuttles and carpools.

### Permission Rules
- A user can only `join` room `trip:{tripId}` if they exist in `core.trip_participants` for that trip, or possess `role='admin'` for the trip's company.
- Non-authorized subscription attempts receive close code `4403 Forbidden`.

---

## 3. Client-to-Server Message Schemas (`v: 1`)

All messages MUST be valid JSON with `v: 1` and maximum payload size of **2048 bytes**. Rate limit is strictly enforced at **≤ 2 location messages/sec** per socket.

### 3.1 Join Trip Room
Join by core trip id, or by the booking service's shuttle trip id (what the apps hold after
booking). The server mirrors the shuttle trip into `core.trips` on first use and answers with
`joined` (4.1), whose `tripId` is the core id to use in later `location` messages.
```json
{ "v": 1, "type": "join", "tripId": 1 }
```
```json
{ "v": 1, "type": "join", "shuttleTripId": 1 }
```
A user who is not the driver, a booked rider (held/confirmed) or an admin of the trip's company is
closed with `4403`.

### 3.2 GPS Location Ingestion (Driver / Rider)
```json
{
  "v": 1,
  "type": "location",
  "tripId": 1,
  "lat": 6.9042,
  "lng": 79.9547,
  "speed": 11.4,
  "heading": 260.0,
  "accuracy": 4.2,
  "recordedAt": "2026-10-15T08:30:00.000Z"
}
```
*Filtering Rule:* Points with `accuracy > 100.0` meters or `recordedAt` skew > 5 minutes are discarded from anomaly calculations.

### 3.3 Heartbeat Ping
```json
{
  "v": 1,
  "type": "ping"
}
```

### 3.4 Manual SOS Trigger
```json
{
  "v": 1,
  "type": "sos",
  "tripId": 1,
  "lat": 6.9042,
  "lng": 79.9547,
  "note": "Emergency assistance requested"
}
```

---

## 4. Server-to-Client Message Schemas

### 4.1 Room Joined Acknowledgment
Sent immediately upon joining, includes the last known positions of all trip participants:
```json
{
  "v": 1,
  "type": "joined",
  "tripId": 1,
  "participants": [
    {
      "userId": 2,
      "role": "driver",
      "lastLocation": {
        "lat": 6.9041,
        "lng": 79.9545,
        "speed": 11.4,
        "heading": 260.0,
        "recordedAt": "2026-10-15T08:29:58.000Z"
      }
    }
  ]
}
```

### 4.2 Location Broadcast
Relayed to all participants in `trip:{tripId}` within ≤ 500ms:
```json
{
  "v": 1,
  "type": "location",
  "tripId": 1,
  "userId": 2,
  "role": "driver",
  "lat": 6.9042,
  "lng": 79.9547,
  "speed": 11.4,
  "heading": 260.0,
  "accuracy": 4.2,
  "recordedAt": "2026-10-15T08:30:00.000Z"
}
```

### 4.3 Route Deviation (escalation ladder)
Evaluated on every driver fix against the published corridor (`safety.route_boundaries`); a trip
without a corridor has no deviation detection. Thresholds: **mild ≥ 250 m**, **severe ≥ 1000 m**,
with hysteresis (consecutive normal fixes are required to step back down).

When the ladder changes state, the trip room receives `type: "anomaly"` with the new state in
lower case: `normal`, `warning`, `admin_alert` or `auto_sos`.
```json
{ "v": 1, "type": "anomaly", "tripId": 1, "level": "warning",
  "distanceM": 320.5, "consecutivePoints": 3, "timestamp": "2026-10-15T08:30:03.000Z" }
```

On `admin_alert` the event is logged in `safety.anomaly_log` and `company-admins:<companyId>` also
receives:
```json
{ "v": 1, "type": "admin_alert", "anomalyId": 41, "tripId": 1, "userId": 2, "level": "admin_alert",
  "distanceM": 1180.2, "lat": 6.9042, "lng": 79.9547, "timestamp": "2026-10-15T08:31:10.000Z" }
```
On `auto_sos` an SOS with `trigger: "auto_anomaly"` is opened (see 4.4); there is no separate
deviation message.

> Earlier drafts of this document described a `type: "deviation"` message with threshold fields.
> The server has never sent it; clients must handle `anomaly` / `admin_alert` as above.

### 4.3a Stall and Trip End
Both come from the movement detector, on GPS timestamps (not wall-clock timers).

| Message | When | Rooms |
|---|---|---|
| `anomaly`, `level: "stall"` | Vehicle stationary (< 1 m/s, within 40 m) for `STALL_MIN_DURATION_SEC` (300 s). Logged. Fields: `anomalyId`, `stationarySec`, `lat`, `lng` | trip room; admins get it as `admin_alert` with `userId` |
| `anomaly`, `level: "stall_cleared"` | Moving again after a stall. Fields: `stationarySec` | trip room |
| `trip_end` | Within 150 m of the corridor terminus and stationary for 60 s. The trip is marked completed. Fields: `distanceToTerminusM` | trip room and admins |

```json
{ "v": 1, "type": "trip_end", "tripId": 1, "distanceToTerminusM": 42.7, "timestamp": "2026-10-15T09:02:00.000Z" }
```

### 4.4 Emergency SOS
Opened manually (`POST /safety/sos`, or the `sos` socket message) or automatically by the
deviation ladder. The trip room receives `type: "sos"`; `company-admins:<companyId>` receives the
same payload as `type: "sos_admin_alert"` (a trip-less SOS goes to admins only):
```json
{
  "v": 1,
  "type": "sos",
  "eventId": 14,
  "tripId": 1,
  "userId": 5,
  "userName": "Kasun Wijesinghe",
  "trigger": "manual",
  "lat": 6.9042,
  "lng": 79.9547,
  "status": "open",
  "note": "SOS raised from live tracking screen",
  "timestamp": "2026-10-15T08:30:15.000Z"
}
```
`trigger` is `manual` or `auto_anomaly`. `lat`/`lng` are `null` when no position was sent (a
request with only one of them is rejected with 400). Only one SOS per user per trip can be open; a
repeat press returns the open event instead of broadcasting again.

When an admin acknowledges or resolves it, both the trip room and the admins receive:
```json
{ "v": 1, "type": "sos_status", "eventId": 14, "tripId": 1, "status": "acknowledged",
  "resolvedAt": null, "timestamp": "2026-10-15T08:31:02.000Z" }
```

### 4.4a Watchdog Alerts (signal lost / overdue)
Raised by safety-service's periodic watchdog sweep (every `WATCHDOG_INTERVAL_MS`, default 30 s),
not by an incoming fix. Sent as `type: "anomaly"` to the trip room and as `type: "admin_alert"` to
`company-admins:<companyId>`, and logged in `safety.anomaly_log`:

| `level` | When | Extra fields |
|---|---|---|
| `signal_lost` | The tracked stream (driver; any participant on a driverless trip) has sent no fix for `SIGNAL_LOST_SEC` (120 s) while the trip is active. Once per silent gap. | `silentSec`, `lastFixAt`, `lat`/`lng` of the last fix |
| `signal_restored` | Fixes resumed after a `signal_lost`. | `gapSec`, `resumedAt`, `lostAnomalyId` |
| `overdue` | A tracked shuttle trip with a published corridor is `OVERDUE_GRACE_MIN` (15 min) past its planned arrival and has not ended. Once per trip. | `overdueMin`, `plannedArrival`, `lastFixAt` |

```json
{ "v": 1, "type": "anomaly", "anomalyId": 88, "tripId": 11, "userId": 2, "level": "signal_lost",
  "silentSec": 154, "lastFixAt": "2026-12-13T08:30:00.000+00:00", "lat": 6.9042, "lng": 79.9547,
  "timestamp": "2026-12-13T08:32:34.000Z" }
```

### 4.5 Error Notification
```json
{
  "v": 1,
  "type": "error",
  "code": "RATE_LIMIT_EXCEEDED",
  "message": "Maximum 2 location reports per second allowed."
}
```

---

## 5. Heartbeat & Disconnection Lifecycle
- **Server Heartbeat:** The server sends a WebSocket ping frame every **30 seconds**.
- Sockets failing to respond with pong within **2 consecutive cycles** (60s) are terminated with code `1006`.
- **Client heartbeat:** while joined, clients send `{"v":1,"type":"ping"}` every 25 s and treat 10 s without any server message as a dead (half-open) connection.
- **Client Reconnection Strategy:** Exponential backoff with jitter:
  $$t_{\text{backoff}} = \min(30\text{s}, 1\text{s} \times 2^{\text{attempt}}) \pm \text{random}(0, 1\text{s})$$

---

## 6. RFC 6455 Custom WebSocket Close Codes
| Code | Reason | Meaning |
|---|---|---|
| `1000` | Normal Closure | Trip ended or client navigated away |
| `1001` | Going Away | Server restarting / maintenance |
| `4401` | Unauthorized | Missing, invalid or expired token. Sent after the handshake (never as an HTTP 401, which clients only see as `1006`), and to an open session when its JWT expires. Clients refresh the access token and reconnect; stop if a fresh token is refused again. |
| `4403` | Forbidden | User not authorized for this trip or company |
| `4404` | Trip Not Found | Invalid trip ID |
| `4429` | Rate Limited | Message frequency exceeded safety caps |
