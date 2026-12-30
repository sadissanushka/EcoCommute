# EcoCommute — Corporate Employee Shuttle & Carpool Platform

**Group 05 ("Stack Kings")** — Full-stack microservices platform for corporate shuttle fleet booking, custom OSM-based carpool navigation, double-entry fare & carbon accounting, real-time route deviation safety, and privacy-preserving municipal analytics.

---

## 1. Team & Module Architecture

| Module | Scope | Lead | Service / App | Host → Container Port |
| :--- | :--- | :--- | :--- | :--- |
| **Module 1** | **Ride Matching & Custom Navigation Engine** (Dijkstra, A\*, Bidirectional A\*, NN + 2-opt, Spatial Grid Snapping, Route-Overlap Matcher, Self-Hosted Tiles) | Thisera W.S.S.A. (`244208R`) | `services/routing-engine`, `infra/tiles` | `13000` → `3000` (`8088` tiles) |
| **Module 2** | **Fleet & Shuttle Booking + Auth & API Gateway** (JWT/RBAC, `FOR UPDATE` seat locks, Idempotency, Waitlists, Hidden Bookings, Profile & Preferences Sync) | Chamara W.P.R. (`234250D`) | `services/auth`, `services/booking`, `services/gateway` | `3001`, `3002`, `18080` → `8080` |
| **Module 3** | **Wallet & Carbon Accounting** (Double-entry append-only LKR-cents ledger, DEFRA 2024 GHG, Marginal Detour Fair-Split, Versioned DB Migrations) | Zainy T.N.S. (`244236B`) | `services/wallet`, `infra/migrations` | `18083` → `8083` (`3003` local) |
| **Module 4** | **Safety Layer & Real-Time Telematics** (WebSocket GPS rooms, Haversine route-deviation ladder, Live Proximity Alerts, Manual/Auto SOS, Corporate OTP, Nginx TLS) | Amaraweera M.T.P. (`244015X`) | `services/safety`, `infra/nginx` | `14400` → `4400`, `80` / `443` |
| **Module 5** | **Admin & Government Dashboards + Privacy Engine** (ETL, Materialized Views, $k$-Anonymity, Laplace $\varepsilon$-DP, Privacy Budget Ledger) | Kulapputhanthri A.J. (`244108K`) | `services/analytics`, `apps/dashboards` | `18085` → `8085`, `3005` |
| **Commuter & Mobile App** | **Unified Commuter Web & Native Android/iOS App** (React + Vite + Capacitor + Leaflet — Real GPS, Shuttle Map & Seat Booking, Carpool Publishing/Matching, Commute Preferences, QR Pass, Driver HUD Nav, Live Tracking, Wallet, SOS) | Shared (`apps/commuter-mobile-app`) | `apps/commuter-mobile-app` | `5173` → `80` / APK |

---

## 2. System Overview

```mermaid
flowchart TD
    subgraph Clients["Client Applications"]
        CW["Commuter Web App<br/>(:5173 · React + Leaflet)"]
        MOB["Native Mobile App<br/>(Capacitor Android / iOS)"]
        DASH["Executive & Gov Dashboards<br/>(:3005 · Next.js)"]
    end

    subgraph Edge["Edge & API Routing"]
        NGX["Nginx TLS Reverse Proxy<br/>(:80 / :443)"]
        GW["API Gateway<br/>(:18080 -> :8080)"]
    end

    subgraph Services["Core Microservices"]
        AUTH["Auth Service<br/>(:3001)"]
        BOOK["Booking Service<br/>(:3002)"]
        ROUTE["Routing Engine<br/>(:13000 -> :3000 · 206k OSM Nodes)"]
        WALLET["Wallet & DEFRA Carbon<br/>(:18083 -> :8083)"]
        SAFETY["Safety & Live GPS WS<br/>(:14400 -> :4400 · /ws)"]
        ANALYTICS["Analytics & DP Engine<br/>(:18085 -> :8085)"]
    end

    subgraph Maps["Map Tiles & Geocoding"]
        TILES["Tileserver-GL (Optional Profile)<br/>(:8088 · Planetiler MBTiles)"]
        OSM["OpenStreetMap Tiles & Nominatim"]
    end

    DB[("PostgreSQL 16 + PostGIS 3.4<br/>(:5432 / corporate_shuttle)<br/>core | auth | booking | public (routing) | wallet | safety | analytics")]

    CW & MOB & DASH --> NGX
    CW & MOB & DASH --> GW
    CW & MOB -. "Live GPS Telemetry (/ws)" .-> SAFETY
    CW & MOB -. "Map Tiles & Reverse Geocode" .-> OSM

    NGX -- "/api/*" --> GW
    NGX -- "/ws" --> SAFETY
    NGX -- "/tiles/*" --> TILES

    GW --> AUTH & BOOK & ROUTE & WALLET & SAFETY & ANALYTICS
    AUTH & BOOK & ROUTE & WALLET & SAFETY & ANALYTICS --> DB
```

---

## 3. Core Platform Capabilities

- **Real Device GPS & Zero-Demo Policy ([`NO_DEMO_CODE_POLICY.md`](NO_DEMO_CODE_POLICY.md)):**
  - All location pickers, live driver navigation, and passenger tracking read real `navigator.geolocation` fixes (`getCurrentPosition` / `watchPosition`), OpenStreetMap Nominatim place search, and interactive Leaflet map taps — with zero simulated driving loops or hardcoded placeholders.
- **End-to-End Carpool Lifecycle & Live Driver-to-Passenger Tracking:**
  - Hosts publish rides with real GPS/map coordinates, view the A\* OSM road path and live **DEFRA 2024 CO₂ Avoided & Per-Seat Fair Share** directly inside Ride Publishing, and start live GPS broadcasting (`ActiveDriverNavigation`).
  - Matched passengers see live driver position, speed, ETA, and street name over the Safety WebSocket (`ws://localhost:14400/ws`) in a docked, non-overlapping map layout (`LiveTracking`).
- **Shuttle Corridor Mapping & Seat Booking:**
  - Interactive Leaflet map in `Find Your Shuttle` renders actual multi-stop OSM road-network paths for every shuttle corridor, supports intermediate stop search, real GPS nearest-stop snapping, party seat locking, and waitlists.
- **End-to-End Wired Commute Preferences:**
  - Save real Home Pickup & Office Hub GPS/map pins, weekly commute days & Morning/Evening windows, preferred transit mode (`Corporate Shuttle`, `Colleague Carpool`, or `Multi-Modal Express` with first/last-mile carpool feeder distance), `Women-Only` filter synced to `safety.safety_preferences` (Contract C3), personal SOS emergency contact, and live GPS **Proximity Alerts** (`300 m` / `500 m` / `1 km`) during tracking.

---

## 4. Module 1 Highlights (Routing & Matching Engine)

- **Hand-Written Pathfinding (`services/routing-engine/src/routing/`):**
  - `dijkstra.ts` — Shortest distance and fastest travel-time search respecting `is_oneway` edges.
  - `astar.ts` — Admissible Haversine heuristic search ($f(n) = g(n) + h(n)$).
  - `bidirectional.ts` — Simultaneous forward/backward search with consistent symmetric potentials (`algorithm: "bidirectional"`).
- **Spatial Grid Index & PostGIS Startup Resilience:**
  - `graph.ts` indexes 206,000+ Sri Lanka OSM road nodes in `0.01°` spatial buckets for fast nearest-road snapping, with PostgreSQL startup retry so production containers wait for PostGIS recovery before loading the road graph.
- **Ordered Multi-Waypoint Cost Oracle (`POST /route`):** Supports optional `waypoints[]` with leg-by-leg distance/ETA breakdown for Module 3 Fair-Split calculations.
- **Multi-Stop Ordering & Carpool Matching (`services/routing-engine/src/matching/`):**
  - `multiStop.ts` — Nearest-Neighbour construction + 2-opt local search using the road-graph A\* cost oracle.
  - `matcher.ts` — PostGIS-persisted offers/requests/matches, detour-bounded (2,500 m) route-overlap scoring, `womenOnly` preference sync (`safety.safety_preferences`), global greedy capacity assignment, home-coordinate privacy masking on `GET /rides`, and planned `LINESTRING` corridor publishing into `safety.route_boundaries`.
- **Self-Hosted Vector Tiles (`infra/tiles/`):** Planetiler Sri Lanka `.osm.pbf` → `sri-lanka.mbtiles` build script + optional `tileserver-gl` Docker profile (`tiles`).

---

## 5. Getting Started

### 1. Start Database & Entire Stack with Docker Compose
```bash
docker compose up -d --build
```

Open the commuter portal at http://localhost:5173 by default and the dashboards at http://localhost:3005. If you changed the host ports in `.env`, run these commands from the repository root to see the addresses Docker actually published:

```bash
docker compose port commuter-web 80
docker compose port postgis 5432
curl http://localhost:18080/health
```

For example, if the first command prints `127.0.0.1:15173`, open http://localhost:15173. The last command checks the API gateway.

*(Optional)* To also build and serve self-hosted Sri Lanka vector tiles:
```bash
./infra/tiles/build-tiles.sh
docker compose --profile tiles up -d tileserver
```

### 2. Run Versioned Database Migrations
The migration runner reads the root `.env` and connects from your host machine. If you set `POSTGIS_HOST_PORT=15432`, use `localhost:15432` in `DATABASE_URL` and set `DB_PORT=15432` there too. Containers still use `postgis:5432`.

```bash
cd infra/migrations
npm install
npm run migrate:up
npm run migrate:status
```

### 3. Populate Sri Lanka OSM Road Graph (Optional Full Extract)
```bash
python scripts/download_osm.py
python scripts/osm_to_postgis.py data/sri-lanka-latest.osm.pbf [limit]
```

### 4. Local Development (Routing Engine & Commuter Web / APK)
```bash
# Routing Engine (:3000)
cd services/routing-engine
npm install
npm run dev

# Unified Commuter & Mobile App — Web Dev (:5173)
cd apps/commuter-mobile-app
npm install
npm run dev

# Unified Commuter & Mobile App — Android APK (Capacitor)
cd apps/commuter-mobile-app
npm run cap:sync
cd android && ./gradlew assembleDebug
```

---

## 6. Verification & Benchmarks

```bash
# Module 1: Routing & Matching Engine (42 unit & API tests)
cd services/routing-engine && npm run lint && npm test

# Module 1: Concurrent /route load benchmark
cd services/routing-engine && npx tsx scripts/loadTestRoute.ts

# Module 2: Auth & Booking Services (20 auth + 17 booking tests)
cd services/auth && npm run lint && npm test
cd services/booking && npm run lint && npm test

# Module 3: Wallet & DEFRA Carbon Service
cd services/wallet && npm run lint && npm test

# Module 4: Safety & Live WebSocket Service (50 tests)
cd services/safety && npm run lint && npm test

# Commuter Web Type-Check & Production Build
cd apps/commuter-mobile-app && npm run lint && npm run build
```

---

## 7. Key Documentation
- [`NO_DEMO_CODE_POLICY.md`](NO_DEMO_CODE_POLICY.md) — Real GPS, real PostGIS road-network, and zero-placeholder engineering policy
- [`Plan/Team_Integration_Guide_Stack_Kings.md`](Plan/Team_Integration_Guide_Stack_Kings.md) — Cross-module contracts (C1–C11) & shared DB conventions
- [`Plan/EcoCommute_Master_Demo_Presentation_Guide.md`](Plan/EcoCommute_Master_Demo_Presentation_Guide.md) — End-to-end system demo walkthrough
- [`docs/openapi/openapi.yaml`](docs/openapi/openapi.yaml) — Unified OpenAPI 3.1 specification
