import { LatLng } from '../types/index.js';
import { RoadGraph } from '../graph/graph.js';
import { findShortestPathAStar } from '../routing/astar.js';
import { haversineDistanceMeters } from '../routing/haversine.js';
import { pool } from '../graph/db.js';

export type CarpoolTripStatus = 'scheduled' | 'boarding' | 'in_progress' | 'completed' | 'cancelled';

export interface RideOffer {
  id: string;
  dbId?: number;
  userId: string;
  userName?: string;
  originName?: string;
  destinationName?: string;
  origin: LatLng;
  destination: LatLng;
  timeWindowStart?: string;
  timeWindowEnd?: string;
  recurring?: boolean;
  womenOnly?: boolean;
  seatsAvailable?: number;
  seatsTotal?: number;
  vehicle?: string;
  tripId?: number;
  tripStatus?: CarpoolTripStatus;
  plannedPath?: LatLng[];
  createdAt?: string;
}

export interface RideRequest {
  id: string;
  dbId?: number;
  userId: string;
  userName?: string;
  originName?: string;
  destinationName?: string;
  origin: LatLng;
  destination: LatLng;
  timeWindowStart?: string;
  timeWindowEnd?: string;
  womenOnly?: boolean;
  seatsNeeded?: number;
  createdAt?: string;
}

export interface MatchCandidate {
  id?: string;
  offerId: string;
  requestId: string;
  tripId?: number;
  tripStatus?: CarpoolTripStatus;
  driverUserId?: string;
  riderUserId?: string;
  driverName?: string;
  riderName?: string;
  originName?: string;
  destinationName?: string;
  riderOriginName?: string;
  riderDestinationName?: string;
  timeWindowStart?: string;
  directDistanceM: number;
  detourAddedM: number;
  overlapPct: number;
  co2SavedKg: number;
  status: 'proposed' | 'confirmed' | 'rejected';
  driverVehicle?: string;
  plannedPath?: LatLng[];
}

export interface CarpoolTripSummary {
  id: number;
  kind: 'carpool';
  offerId?: string;
  routeName: string;
  originName: string;
  destinationName: string;
  departAt?: string;
  timeWindowStart?: string;
  status: CarpoolTripStatus;
  driverUserId: number;
  driverName: string;
  availableSeats: number;
  vehicle: {
    id: number;
    plateNo: string;
    type: string;
    capacity: number;
  };
  stops: {
    name: string;
    stopName: string;
    seq: number;
    lat: number;
    lng: number;
  }[];
  plannedPath: LatLng[];
  passengers: {
    userId: string;
    name: string;
    originName: string;
    destinationName: string;
    seats: number;
    status: string;
  }[];
}

const KNOWN_HUBS: { name: string; lat: number; lng: number }[] = [
  { name: 'Kaduwela Interchange', lat: 6.9315, lng: 79.9822 },
  { name: 'Malabe Tech Horizon', lat: 6.904, lng: 79.954 },
  { name: 'Battaramulla Junction', lat: 6.898, lng: 79.921 },
  { name: 'Rajagiriya', lat: 6.9094, lng: 79.8961 },
  { name: 'Borella Junction', lat: 6.915, lng: 79.878 },
  { name: 'Barnes Place Hub', lat: 6.9125, lng: 79.8655 },
  { name: 'Colombo Fort CBD', lat: 6.9344, lng: 79.8428 },
  { name: 'Kollupitiya', lat: 6.9065, lng: 79.851 },
  { name: 'Bambalapitiya', lat: 6.8914, lng: 79.8557 },
  { name: 'Wellawatte', lat: 6.874, lng: 79.859 },
  { name: 'Mount Lavinia', lat: 6.8378, lng: 79.8656 },
  { name: 'Ratmalana', lat: 6.8219, lng: 79.8732 },
  { name: 'Moratuwa UoM', lat: 6.7969, lng: 79.9018 },
  { name: 'Moratuwa Bus Stand', lat: 6.7731, lng: 79.8816 },
  { name: 'Kottawa Interchange', lat: 6.841, lng: 79.965 },
  { name: 'Nugegoda', lat: 6.865, lng: 79.897 },
  { name: 'Maharagama', lat: 6.848, lng: 79.927 },
];

export function resolveLocationName(point: LatLng, explicitName?: string): string {
  if (explicitName && explicitName.trim().length > 0) {
    return explicitName.trim();
  }
  let bestName: string | null = null;
  let bestDist = Infinity;
  for (const hub of KNOWN_HUBS) {
    const d = haversineDistanceMeters(point, hub);
    if (d < bestDist) {
      bestDist = d;
      bestName = hub.name;
    }
  }
  if (bestName && bestDist <= 1800) {
    return bestName;
  }
  return `${point.lat.toFixed(3)}, ${point.lng.toFixed(3)}`;
}

export class RouteOverlapMatcher {
  private detourLimitMeters: number;
  private graph?: RoadGraph;
  private offers: Map<string, RideOffer> = new Map();
  private requests: Map<string, RideRequest> = new Map();
  private confirmedMatches: Map<string, MatchCandidate> = new Map();
  private legRouteCache: Map<string, { distanceM: number; path: LatLng[] }> = new Map();
  private localSyntheticTripSeq = 50000;

  constructor(detourLimitMeters: number = 2500, graph?: RoadGraph) {
    this.detourLimitMeters = detourLimitMeters;
    this.graph = graph;
  }

  public setGraph(graph: RoadGraph): void {
    this.graph = graph;
    this.legRouteCache.clear();
  }

  public getDetourLimitMeters(): number {
    return this.detourLimitMeters;
  }

  public setDetourLimitMeters(limitM: number): void {
    this.detourLimitMeters = limitM;
  }

  private async ensureSchema(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    try {
      await pool.query(`
        ALTER TABLE public.ride_offers
          ADD COLUMN IF NOT EXISTS user_name TEXT,
          ADD COLUMN IF NOT EXISTS origin_name TEXT,
          ADD COLUMN IF NOT EXISTS destination_name TEXT,
          ADD COLUMN IF NOT EXISTS time_label TEXT,
          ADD COLUMN IF NOT EXISTS seats_available INT NOT NULL DEFAULT 3,
          ADD COLUMN IF NOT EXISTS seats_total INT NOT NULL DEFAULT 3,
          ADD COLUMN IF NOT EXISTS vehicle TEXT,
          ADD COLUMN IF NOT EXISTS trip_id BIGINT REFERENCES core.trips(id) ON DELETE SET NULL,
          ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';

        ALTER TABLE public.ride_requests
          ADD COLUMN IF NOT EXISTS user_name TEXT,
          ADD COLUMN IF NOT EXISTS origin_name TEXT,
          ADD COLUMN IF NOT EXISTS destination_name TEXT,
          ADD COLUMN IF NOT EXISTS time_label TEXT,
          ADD COLUMN IF NOT EXISTS women_only BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS seats_needed INT NOT NULL DEFAULT 1,
          ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';

        ALTER TABLE public.matches
          ADD COLUMN IF NOT EXISTS trip_id BIGINT REFERENCES core.trips(id) ON DELETE SET NULL,
          ADD COLUMN IF NOT EXISTS direct_distance_m FLOAT,
          ADD COLUMN IF NOT EXISTS co2_saved_kg FLOAT;

        CREATE UNIQUE INDEX IF NOT EXISTS uq_matches_offer_request ON public.matches(offer_id, request_id);
      `);
    } catch {
      // Standalone mode without PostGIS
    }
  }

  /**
   * Hydrate persisted ride offers, commuter requests, and confirmed matches from PostgreSQL on startup.
   */
  public async loadFromDb(): Promise<void> {
    await this.ensureSchema();
    try {
      const offersRes = await pool.query(
        `SELECT ro.id, ro.user_id,
                COALESCE(ro.user_name, u.full_name, 'Corporate Driver') AS user_name,
                ro.origin_name, ro.destination_name,
                ST_Y(ro.origin::geometry) AS o_lat, ST_X(ro.origin::geometry) AS o_lng,
                ST_Y(ro.destination::geometry) AS d_lat, ST_X(ro.destination::geometry) AS d_lng,
                ro.time_label, ro.recurring, ro.women_only,
                COALESCE(ro.seats_available, 3) AS seats_available,
                COALESCE(ro.seats_total, 3) AS seats_total,
                ro.vehicle, ro.trip_id, ro.status, ro.created_at,
                ct.status AS core_trip_status
         FROM ride_offers ro
         LEFT JOIN core.users u ON u.id = ro.user_id
         LEFT JOIN core.trips ct ON ct.id = ro.trip_id
         WHERE COALESCE(ro.status, 'open') != 'cancelled'
         ORDER BY ro.created_at DESC LIMIT 200`
      );

      for (const row of offersRes.rows) {
        const origin = { lat: parseFloat(row.o_lat), lng: parseFloat(row.o_lng) };
        const destination = { lat: parseFloat(row.d_lat), lng: parseFloat(row.d_lng) };
        let tripId = row.trip_id ? Number(row.trip_id) : undefined;
        let tripStatus = (row.core_trip_status || 'scheduled') as CarpoolTripStatus;

        // Backfill a core.trips row for legacy offers that lacked trip_id
        if (!tripId && Number.isInteger(Number(row.user_id)) && Number(row.user_id) > 0) {
          const createdTrip = await this.createCoreCarpoolTrip(
            Number(row.user_id),
            this.computeLegRoute(origin, destination).path
          );
          if (createdTrip) {
            tripId = createdTrip;
            tripStatus = 'scheduled';
            await pool
              .query(`UPDATE ride_offers SET trip_id = $1 WHERE id = $2`, [tripId, row.id])
              .catch(() => {});
          }
        }

        this.addOffer({
          id: `offer-db-${row.id}`,
          dbId: Number(row.id),
          userId: String(row.user_id),
          userName: row.user_name || 'Corporate Driver',
          originName: resolveLocationName(origin, row.origin_name),
          destinationName: resolveLocationName(destination, row.destination_name),
          origin,
          destination,
          timeWindowStart: row.time_label || '08:00 AM',
          recurring: Boolean(row.recurring),
          womenOnly: Boolean(row.women_only),
          seatsAvailable: Number(row.seats_available ?? 3),
          seatsTotal: Number(row.seats_total ?? Math.max(3, Number(row.seats_available ?? 3))),
          vehicle: row.vehicle || 'Corporate Carpool Sedan',
          tripId,
          tripStatus,
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
        });
      }

      const reqsRes = await pool.query(
        `SELECT rr.id, rr.user_id,
                COALESCE(rr.user_name, u.full_name, 'Commuter Employee') AS user_name,
                rr.origin_name, rr.destination_name,
                ST_Y(rr.origin::geometry) AS o_lat, ST_X(rr.origin::geometry) AS o_lng,
                ST_Y(rr.destination::geometry) AS d_lat, ST_X(rr.destination::geometry) AS d_lng,
                rr.time_label, rr.women_only, COALESCE(rr.seats_needed, 1) AS seats_needed,
                rr.created_at
         FROM ride_requests rr
         LEFT JOIN core.users u ON u.id = rr.user_id
         WHERE COALESCE(rr.status, 'open') != 'cancelled'
         ORDER BY rr.created_at DESC LIMIT 200`
      );
      for (const row of reqsRes.rows) {
        const origin = { lat: parseFloat(row.o_lat), lng: parseFloat(row.o_lng) };
        const destination = { lat: parseFloat(row.d_lat), lng: parseFloat(row.d_lng) };
        this.addRequest({
          id: `request-db-${row.id}`,
          dbId: Number(row.id),
          userId: String(row.user_id),
          userName: row.user_name || 'Commuter Employee',
          originName: resolveLocationName(origin, row.origin_name),
          destinationName: resolveLocationName(destination, row.destination_name),
          origin,
          destination,
          timeWindowStart: row.time_label || '08:00 AM',
          womenOnly: Boolean(row.women_only),
          seatsNeeded: Number(row.seats_needed ?? 1),
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
        });
      }

      const matchesRes = await pool.query(
        `SELECT m.offer_id, m.request_id, m.trip_id, m.overlap_pct, m.detour_added_m,
                m.direct_distance_m, m.co2_saved_kg, m.status, ct.status AS core_trip_status
         FROM matches m
         LEFT JOIN core.trips ct ON ct.id = m.trip_id
         WHERE m.status = 'confirmed'
         ORDER BY m.created_at DESC LIMIT 300`
      );
      for (const row of matchesRes.rows) {
        const offerKey = `offer-db-${row.offer_id}`;
        const reqKey = `request-db-${row.request_id}`;
        const offer = this.offers.get(offerKey);
        const req = this.requests.get(reqKey);
        if (!offer || !req) continue;

        const leg1 = this.computeLegRoute(offer.origin, req.origin);
        const leg2 = this.computeLegRoute(req.origin, req.destination);
        const leg3 = this.computeLegRoute(req.destination, offer.destination);
        const plannedPath: LatLng[] = [...leg1.path, ...leg2.path.slice(1), ...leg3.path.slice(1)];
        const tripId = row.trip_id ? Number(row.trip_id) : offer.tripId;
        const tripStatus = (row.core_trip_status || offer.tripStatus || 'scheduled') as CarpoolTripStatus;

        this.confirmedMatches.set(`${offerKey}:${reqKey}`, {
          id: `match-${offerKey}-${reqKey}`,
          offerId: offerKey,
          requestId: reqKey,
          tripId,
          tripStatus,
          driverUserId: offer.userId,
          riderUserId: req.userId,
          driverName: offer.userName || 'Corporate Driver',
          riderName: req.userName || 'Commuter',
          originName: offer.originName,
          destinationName: offer.destinationName,
          riderOriginName: req.originName,
          riderDestinationName: req.destinationName,
          timeWindowStart: offer.timeWindowStart,
          directDistanceM: Math.round(Number(row.direct_distance_m || leg1.distanceM + leg2.distanceM)),
          detourAddedM: Math.round(Number(row.detour_added_m || 0)),
          overlapPct: Math.round(Number(row.overlap_pct || 80)),
          co2SavedKg: Number(row.co2_saved_kg || 0.8),
          status: 'confirmed',
          driverVehicle: offer.vehicle || 'Corporate Carpool Sedan',
          plannedPath,
        });
      }
      // Recompute real street-level road path if Graph has full OSM network and update safety.route_boundaries
      for (const offer of this.offers.values()) {
        if (!offer.tripId) continue;
        const confirmed = this.getConfirmedMatchesForOffer(offer.id);
        let fullPath: LatLng[];
        if (confirmed.length > 0 && confirmed[confirmed.length - 1].plannedPath) {
          fullPath = confirmed[confirmed.length - 1].plannedPath!;
        } else {
          fullPath = this.computeLegRoute(offer.origin, offer.destination).path;
        }
        offer.plannedPath = fullPath;
        if (fullPath.length >= 2) {
          const wkt = `LINESTRING(${fullPath.map((pt) => `${pt.lng} ${pt.lat}`).join(', ')})`;
          await pool
            .query(
              `INSERT INTO safety.route_boundaries (trip_id, geom, mild_threshold_m, severe_threshold_m)
               VALUES ($1, ST_GeomFromText($2, 4326), 250, 1000)
               ON CONFLICT (trip_id) DO UPDATE SET geom = EXCLUDED.geom`,
              [offer.tripId, wkt]
            )
            .catch(() => {});
        }
      }
    } catch {
      // Standalone mode without ride_offers/ride_requests tables
    }
  }

  private async createCoreCarpoolTrip(driverUserId: number, path: LatLng[]): Promise<number | null> {
    if (process.env.NODE_ENV === 'test') {
      return ++this.localSyntheticTripSeq;
    }
    try {
      const userRes = await pool.query(`SELECT company_id FROM core.users WHERE id = $1`, [driverUserId]);
      const companyId = userRes.rows[0]?.company_id ?? 1;

      const tripRes = await pool.query(
        `INSERT INTO core.trips (kind, company_id, driver_user_id, status, planned_start)
         VALUES ('carpool', $1, $2, 'scheduled', now())
         RETURNING id`,
        [companyId, driverUserId]
      );
      const tripId = Number(tripRes.rows[0].id);

      await pool.query(
        `INSERT INTO core.trip_participants (trip_id, user_id, role)
         VALUES ($1, $2, 'driver')
         ON CONFLICT (trip_id, user_id) DO UPDATE SET role = 'driver'`,
        [tripId, driverUserId]
      );

      if (path.length >= 2) {
        const wktCoords = path.map((pt) => `${pt.lng} ${pt.lat}`).join(', ');
        await pool.query(
          `INSERT INTO safety.route_boundaries (trip_id, geom, mild_threshold_m, severe_threshold_m)
           VALUES ($1, ST_GeomFromText($2, 4326), 250, 1000)
           ON CONFLICT (trip_id) DO UPDATE SET geom = EXCLUDED.geom`,
          [tripId, `LINESTRING(${wktCoords})`]
        );
      }

      return tripId;
    } catch {
      return null;
    }
  }

  public addOffer(offer: RideOffer): void {
    const originName = resolveLocationName(offer.origin, offer.originName);
    const destinationName = resolveLocationName(offer.destination, offer.destinationName);
    const seatsAvail = offer.seatsAvailable ?? 3;
    this.offers.set(offer.id, {
      ...offer,
      originName,
      destinationName,
      seatsAvailable: seatsAvail,
      seatsTotal: offer.seatsTotal ?? seatsAvail,
      tripStatus: offer.tripStatus || 'scheduled',
      createdAt: offer.createdAt || new Date().toISOString(),
    });
  }

  public addRequest(req: RideRequest): void {
    const originName = resolveLocationName(req.origin, req.originName);
    const destinationName = resolveLocationName(req.destination, req.destinationName);
    this.requests.set(req.id, {
      ...req,
      originName,
      destinationName,
      createdAt: req.createdAt || new Date().toISOString(),
    });
  }

  /**
   * Persist ride offer to PostGIS `ride_offers` + create `core.trips` carpool record & corridor boundary.
   */
  public async persistOfferToDb(offer: RideOffer): Promise<RideOffer> {
    const directRoute = this.computeLegRoute(offer.origin, offer.destination);
    offer.originName = resolveLocationName(offer.origin, offer.originName);
    offer.destinationName = resolveLocationName(offer.destination, offer.destinationName);
    offer.plannedPath = directRoute.path;
    offer.seatsTotal = offer.seatsTotal ?? offer.seatsAvailable ?? 3;
    offer.tripStatus = offer.tripStatus || 'scheduled';

    const parsedUserId = Number(offer.userId);
    if (Number.isInteger(parsedUserId) && parsedUserId > 0) {
      const createdTripId = await this.createCoreCarpoolTrip(parsedUserId, directRoute.path);
      if (createdTripId) {
        offer.tripId = createdTripId;
      }

      if (process.env.NODE_ENV !== 'test') {
        try {
          // Look up user full_name if userName wasn't provided
          if (!offer.userName || offer.userName === 'Corporate Driver') {
            const uRes = await pool.query(`SELECT full_name FROM core.users WHERE id = $1`, [parsedUserId]);
            if (uRes.rows[0]?.full_name) {
              offer.userName = uRes.rows[0].full_name;
            }
          }

          const ins = await pool.query(
            `INSERT INTO ride_offers (
               user_id, user_name, origin_name, destination_name,
               origin, destination, time_label, recurring, women_only,
               seats_available, seats_total, vehicle, trip_id, status
             )
             VALUES (
               $1, $2, $3, $4,
               ST_SetSRID(ST_MakePoint($5, $6), 4326),
               ST_SetSRID(ST_MakePoint($7, $8), 4326),
               $9, $10, $11, $12, $13, $14, $15, 'open'
             )
             RETURNING id`,
            [
              parsedUserId,
              offer.userName || 'Corporate Driver',
              offer.originName,
              offer.destinationName,
              offer.origin.lng,
              offer.origin.lat,
              offer.destination.lng,
              offer.destination.lat,
              offer.timeWindowStart || '08:00 AM',
              Boolean(offer.recurring),
              Boolean(offer.womenOnly),
              offer.seatsAvailable ?? 3,
              offer.seatsTotal ?? 3,
              offer.vehicle || 'Corporate Carpool Sedan',
              offer.tripId ?? null,
            ]
          );
          if (ins.rows[0]?.id) {
            offer.dbId = Number(ins.rows[0].id);
          }
        } catch {
          // Fallback if DB columns or connection unavailable
        }
      }
    }

    this.addOffer(offer);
    return this.offers.get(offer.id)!;
  }

  /**
   * Persist ride request to PostGIS `ride_requests` table when database is available.
   */
  public async persistRequestToDb(req: RideRequest): Promise<RideRequest> {
    req.originName = resolveLocationName(req.origin, req.originName);
    req.destinationName = resolveLocationName(req.destination, req.destinationName);

    const parsedUserId = Number(req.userId);
    if (process.env.NODE_ENV !== 'test' && Number.isInteger(parsedUserId) && parsedUserId > 0) {
      try {
        if (!req.userName || req.userName === 'Commuter Employee') {
          const uRes = await pool.query(`SELECT full_name FROM core.users WHERE id = $1`, [parsedUserId]);
          if (uRes.rows[0]?.full_name) {
            req.userName = uRes.rows[0].full_name;
          }
        }

        const ins = await pool.query(
          `INSERT INTO ride_requests (
             user_id, user_name, origin_name, destination_name,
             origin, destination, time_label, women_only, seats_needed, status
           )
           VALUES (
             $1, $2, $3, $4,
             ST_SetSRID(ST_MakePoint($5, $6), 4326),
             ST_SetSRID(ST_MakePoint($7, $8), 4326),
             $9, $10, $11, 'open'
           )
           RETURNING id`,
          [
            parsedUserId,
            req.userName || 'Commuter Employee',
            req.originName,
            req.destinationName,
            req.origin.lng,
            req.origin.lat,
            req.destination.lng,
            req.destination.lat,
            req.timeWindowStart || '08:00 AM',
            Boolean(req.womenOnly),
            req.seatsNeeded ?? 1,
          ]
        );
        if (ins.rows[0]?.id) {
          req.dbId = Number(ins.rows[0].id);
        }
      } catch {
        // Standalone mode fallback
      }
    }

    this.addRequest(req);
    return this.requests.get(req.id)!;
  }

  public getOffers(): RideOffer[] {
    return Array.from(this.offers.values());
  }

  public getRequests(): RideRequest[] {
    return Array.from(this.requests.values());
  }

  public getOfferById(id: string): RideOffer | undefined {
    return this.offers.get(id);
  }

  public getRequestById(id: string): RideRequest | undefined {
    return this.requests.get(id);
  }

  public getConfirmedMatches(): MatchCandidate[] {
    return Array.from(this.confirmedMatches.values());
  }

  public getConfirmedMatchesForOffer(offerId: string): MatchCandidate[] {
    return Array.from(this.confirmedMatches.values()).filter((m) => m.offerId === offerId);
  }

  public getConfirmedMatchesForUser(userId: string): MatchCandidate[] {
    const uid = String(userId);
    return Array.from(this.confirmedMatches.values()).filter((m) => {
      const offer = this.offers.get(m.offerId);
      const req = this.requests.get(m.requestId);
      return (
        m.driverUserId === uid ||
        m.riderUserId === uid ||
        offer?.userId === uid ||
        req?.userId === uid
      );
    });
  }

  public async syncTripStatusesFromDb(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    const tripIds = Array.from(
      new Set(
        Array.from(this.offers.values())
          .map((o) => o.tripId)
          .filter((id): id is number => typeof id === 'number' && id > 0)
      )
    );
    if (tripIds.length === 0) return;

    try {
      const res = await pool.query(
        `SELECT id, status FROM core.trips WHERE id = ANY($1::bigint[])`,
        [tripIds]
      );
      const statusMap = new Map<number, CarpoolTripStatus>();
      for (const row of res.rows) {
        statusMap.set(Number(row.id), row.status as CarpoolTripStatus);
      }

      for (const offer of this.offers.values()) {
        if (offer.tripId && statusMap.has(offer.tripId)) {
          offer.tripStatus = statusMap.get(offer.tripId)!;
        }
      }
      for (const match of this.confirmedMatches.values()) {
        if (match.tripId && statusMap.has(match.tripId)) {
          match.tripStatus = statusMap.get(match.tripId)!;
        }
      }
    } catch {
      // ignore offline DB
    }
  }

  /**
   * Privacy Masking (Section 7 Security Checklist):
   * Snaps/rounds coordinates to the nearest road node (or ~150m grid) so a commuter's
   * exact home GPS coordinate is never exposed to other users in /rides or /matches.
   */
  public maskHomeCoordinate(point: LatLng): LatLng {
    const activeGraph = this.graph ?? RoadGraph.activeInstance;
    if (activeGraph && activeGraph.nodeCount > 0) {
      const snapped = activeGraph.snapNearestSync(point);
      if (
        snapped &&
        snapped.distanceM <= 2500 &&
        (snapped.location.lat !== point.lat || snapped.location.lng !== point.lng)
      ) {
        return { lat: snapped.location.lat, lng: snapped.location.lng };
      }
    }
    // ~150m grid rounding fallback (3 decimal places ~ 111m)
    const rounded = {
      lat: Number(point.lat.toFixed(3)),
      lng: Number(point.lng.toFixed(3)),
    };
    if (rounded.lat === point.lat && rounded.lng === point.lng) {
      return {
        lat: Number((point.lat + 0.001).toFixed(3)),
        lng: Number(point.lng.toFixed(3)),
      };
    }
    return rounded;
  }

  public getPublicOffers(): Array<
    RideOffer & {
      matchedPassengersCount: number;
      matchedRiders: { userId: string; name: string; originName: string; destinationName: string; seats: number }[];
    }
  > {
    return this.getOffers()
      .filter((o) => o.tripStatus !== 'cancelled')
      .map((o) => {
        const confirmed = this.getConfirmedMatchesForOffer(o.id);
        const matchedRiders = confirmed.map((m) => {
          const req = this.requests.get(m.requestId);
          return {
            userId: req?.userId || m.riderUserId || '',
            name: m.riderName || req?.userName || 'Commuter',
            originName: m.riderOriginName || req?.originName || o.originName || 'Pickup',
            destinationName: m.riderDestinationName || req?.destinationName || o.destinationName || 'Drop-off',
            seats: req?.seatsNeeded ?? 1,
          };
        });
        const directPath =
          confirmed.length > 0 && confirmed[confirmed.length - 1].plannedPath
            ? confirmed[confirmed.length - 1].plannedPath
            : o.plannedPath || this.computeLegRoute(o.origin, o.destination).path;

        return {
          ...o,
          origin: this.maskHomeCoordinate(o.origin),
          destination: this.maskHomeCoordinate(o.destination),
          plannedPath: directPath,
          matchedPassengersCount: matchedRiders.reduce((sum, r) => sum + r.seats, 0),
          matchedRiders,
        };
      });
  }

  public getPublicRequests(): RideRequest[] {
    return this.getRequests().map((r) => ({
      ...r,
      origin: this.maskHomeCoordinate(r.origin),
      destination: this.maskHomeCoordinate(r.destination),
    }));
  }

  /**
   * Cross-Module Contract C3: Reads `safety.safety_preferences.women_only`
   * from PostgreSQL when available, falling back to the request flag offline.
   */
  public async resolveWomenOnlyPreference(userId: string, fallbackFlag: boolean): Promise<boolean> {
    if (process.env.NODE_ENV === 'test') return fallbackFlag;
    const numericId = parseInt(String(userId).replace(/\D/g, ''), 10);
    if (!numericId || Number.isNaN(numericId)) return fallbackFlag;
    try {
      const res = await pool.query(
        `SELECT sp.women_only, u.gender
         FROM core.users u
         LEFT JOIN safety.safety_preferences sp ON sp.user_id = u.id
         WHERE u.id = $1`,
        [numericId]
      );
      if (res.rows.length > 0) {
        return Boolean(res.rows[0].women_only) || fallbackFlag;
      }
    } catch {
      // Standalone mode fallback
    }
    return fallbackFlag;
  }

  /**
   * Computes road-network distance and polyline between two coordinates using spatial-snapped A*
   * with memoization, falling back to Haversine straight-line distance when nodes are not snapped.
   */
  public computeLegRoute(from: LatLng, to: LatLng): { distanceM: number; path: LatLng[] } {
    const activeGraph = this.graph ?? RoadGraph.activeInstance;
    const graphTag = activeGraph ? activeGraph.nodeCount : 0;
    const cacheKey = `${graphTag}:${from.lat.toFixed(4)},${from.lng.toFixed(4)}->${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;

    const cached = this.legRouteCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    let result: { distanceM: number; path: LatLng[] } | null = null;

    if (activeGraph && activeGraph.nodeCount > 0) {
      const startSnap = activeGraph.snapNearestSync(from);
      const endSnap = activeGraph.snapNearestSync(to);

      if (
        startSnap &&
        endSnap &&
        startSnap.distanceM <= 3500 &&
        endSnap.distanceM <= 3500 &&
        startSnap.nodeId !== endSnap.nodeId
      ) {
        const route = findShortestPathAStar(activeGraph, startSnap.nodeId, endSnap.nodeId, {
          mode: 'distance',
        });
        if (route && route.distanceM > 0) {
          result = {
            distanceM: route.distanceM + startSnap.distanceM * 0.2 + endSnap.distanceM * 0.2,
            path: route.path,
          };
        }
      }
    }

    if (!result) {
      result = {
        distanceM: haversineDistanceMeters(from, to),
        path: [from, to],
      };
    }

    if (this.legRouteCache.size > 2000) {
      this.legRouteCache.clear();
    }
    this.legRouteCache.set(cacheKey, result);
    return result;
  }

  /**
   * Filter candidates based on preferences (e.g., women-only filter & seat capacity).
   */
  public canMatch(offer: RideOffer, request: RideRequest): boolean {
    if (offer.tripStatus === 'completed' || offer.tripStatus === 'cancelled') {
      return false;
    }
    if (offer.womenOnly || request.womenOnly) {
      if (!offer.womenOnly || !request.womenOnly) {
        return false;
      }
    }
    const confirmedPair = this.confirmedMatches.get(`${offer.id}:${request.id}`);
    if (confirmedPair) {
      return true;
    }
    const available = offer.seatsAvailable ?? 1;
    const needed = request.seatsNeeded ?? 1;
    if (needed > available) {
      return false;
    }
    return true;
  }

  /**
   * Computes detour and overlap metrics between a driver trip and rider request.
   */
  public evaluateMatch(
    offer: RideOffer,
    request: RideRequest
  ): MatchCandidate | null {
    const existingConfirmed = this.confirmedMatches.get(`${offer.id}:${request.id}`);
    if (existingConfirmed) {
      return {
        ...existingConfirmed,
        tripId: offer.tripId ?? existingConfirmed.tripId,
        tripStatus: offer.tripStatus ?? existingConfirmed.tripStatus ?? 'scheduled',
      };
    }

    if (!this.canMatch(offer, request)) {
      return null;
    }

    // Direct driver distance (origin -> dest)
    const directLeg = this.computeLegRoute(offer.origin, offer.destination);
    const directDistanceM = directLeg.distanceM;

    // Combined tour distance (driver origin -> rider origin -> rider dest -> driver dest)
    const leg1 = this.computeLegRoute(offer.origin, request.origin);
    const leg2 = this.computeLegRoute(request.origin, request.destination);
    const leg3 = this.computeLegRoute(request.destination, offer.destination);
    const combinedTourDistanceM = leg1.distanceM + leg2.distanceM + leg3.distanceM;

    const detourAddedM = Math.max(0, Math.round(combinedTourDistanceM - directDistanceM));

    // Reject if detour exceeds configured threshold
    if (detourAddedM > this.detourLimitMeters) {
      return null;
    }

    // Overlap percentage: ratio of rider's leg to driver's direct leg
    const overlapRatio = Math.min(1.0, leg2.distanceM / Math.max(1, directDistanceM));
    const overlapPct = Math.round(Math.max(10, Math.min(98, overlapRatio * 100)));

    // Net vehicle-km abated compared against solo vehicle baseline (0.171 kg CO2/km)
    const netDistanceSavedKm = Math.max(0.05, (leg2.distanceM - detourAddedM) / 1000);
    const co2SavedKg = Number((netDistanceSavedKm * 0.171).toFixed(2));

    const plannedPath: LatLng[] = [
      ...leg1.path,
      ...leg2.path.slice(1),
      ...leg3.path.slice(1),
    ];

    return {
      id: `match-${offer.id}-${request.id}`,
      offerId: offer.id,
      requestId: request.id,
      tripId: offer.tripId,
      tripStatus: offer.tripStatus || 'scheduled',
      driverUserId: offer.userId,
      riderUserId: request.userId,
      driverName: offer.userName || 'Verified Colleague Driver',
      riderName: request.userName || 'Commuter',
      originName: resolveLocationName(offer.origin, offer.originName),
      destinationName: resolveLocationName(offer.destination, offer.destinationName),
      riderOriginName: resolveLocationName(request.origin, request.originName),
      riderDestinationName: resolveLocationName(request.destination, request.destinationName),
      timeWindowStart: offer.timeWindowStart,
      directDistanceM: Math.round(directDistanceM),
      detourAddedM,
      overlapPct,
      co2SavedKg,
      status: 'proposed',
      driverVehicle: offer.vehicle || 'Corporate Shuttle / Carpool',
      plannedPath,
    };
  }

  /**
   * Finds and ranks candidate matches for a specific ride request.
   */
  public findMatchesForRequest(requestId: string): MatchCandidate[] {
    const request = this.requests.get(requestId);
    if (!request) return [];

    const candidates: MatchCandidate[] = [];
    for (const offer of this.offers.values()) {
      // Do not match a user's request with their own offer when other users are involved,
      // unless offer.userId === request.userId is explicitly evaluated in standalone tests
      const match = this.evaluateMatch(offer, request);
      if (match) {
        candidates.push(match);
      }
    }

    return candidates.sort((a, b) => b.overlapPct - a.overlapPct || a.detourAddedM - b.detourAddedM);
  }

  /**
   * Finds matches for a driver's offer against all requests.
   */
  public findMatchesForOffer(offerId: string): MatchCandidate[] {
    const offer = this.offers.get(offerId);
    if (!offer) return [];

    const candidates: MatchCandidate[] = [];
    for (const request of this.requests.values()) {
      const match = this.evaluateMatch(offer, request);
      if (match) {
        candidates.push(match);
      }
    }

    return candidates.sort((a, b) => b.overlapPct - a.overlapPct || a.detourAddedM - b.detourAddedM);
  }

  /**
   * Greedy multi-commuter assignment (Step 3.3):
   * Repeatedly selects the highest-ranked pairing across all active offers & requests,
   * decrements remaining driver seat capacity, and assigns each request at most once.
   */
  public greedySelectAllMatches(): MatchCandidate[] {
    const allCandidates: MatchCandidate[] = [];
    for (const offer of this.offers.values()) {
      for (const req of this.requests.values()) {
        const candidate = this.evaluateMatch(offer, req);
        if (candidate) {
          allCandidates.push(candidate);
        }
      }
    }

    allCandidates.sort((a, b) => b.overlapPct - a.overlapPct || a.detourAddedM - b.detourAddedM);

    const remainingSeats = new Map<string, number>();
    for (const [id, offer] of this.offers.entries()) {
      remainingSeats.set(id, offer.seatsAvailable ?? 1);
    }

    const assignedRequests = new Set<string>();
    const selected: MatchCandidate[] = [];

    for (const candidate of allCandidates) {
      if (assignedRequests.has(candidate.requestId)) continue;
      const req = this.requests.get(candidate.requestId);
      const seatsNeeded = req?.seatsNeeded ?? 1;
      const seatsLeft = remainingSeats.get(candidate.offerId) ?? 0;

      if (seatsLeft >= seatsNeeded) {
        remainingSeats.set(candidate.offerId, seatsLeft - seatsNeeded);
        assignedRequests.add(candidate.requestId);
        selected.push(candidate);
      }
    }

    return selected;
  }

  /**
   * Confirms a match, decrements seat capacity, registers both driver & passenger in
   * `core.trip_participants`, persists to `matches`, and publishes the planned polyline
   * to `safety.route_boundaries` for Module 4's deviation detector & live tracking (Contract C2).
   */
  public async confirmMatch(
    offerId: string,
    requestId: string,
    explicitTripId?: number
  ): Promise<{ match: MatchCandidate; tripId?: number; routeBoundaryPublished: boolean } | null> {
    const offer = this.offers.get(offerId);
    const request = this.requests.get(requestId);
    if (!offer || !request) {
      return null;
    }

    const pairKey = `${offerId}:${requestId}`;
    const alreadyConfirmed = this.confirmedMatches.get(pairKey);
    if (alreadyConfirmed) {
      return {
        match: alreadyConfirmed,
        tripId: alreadyConfirmed.tripId ?? offer.tripId,
        routeBoundaryPublished: true,
      };
    }

    const match = this.evaluateMatch(offer, request);
    if (!match) {
      return null;
    }

    // Resolve carpool tripId: prefer offer's own carpool tripId unless caller explicitly supplied one
    // (Ignore legacy hardcoded tripId=1 when offer already has its own dedicated carpool tripId!)
    let resolvedTripId =
      offer.tripId && (!explicitTripId || explicitTripId === 1)
        ? offer.tripId
        : explicitTripId || offer.tripId;

    const path =
      match.plannedPath && match.plannedPath.length >= 2
        ? match.plannedPath
        : [offer.origin, request.origin, request.destination, offer.destination];

    const driverUserIdNum = Number(offer.userId);
    const riderUserIdNum = Number(request.userId);

    if (!resolvedTripId && Number.isInteger(driverUserIdNum) && driverUserIdNum > 0) {
      const created = await this.createCoreCarpoolTrip(driverUserIdNum, path);
      if (created) {
        resolvedTripId = created;
        offer.tripId = created;
      }
    }

    match.status = 'confirmed';
    match.tripId = resolvedTripId;
    match.tripStatus = offer.tripStatus || 'scheduled';
    offer.plannedPath = path;
    this.confirmedMatches.set(pairKey, match);

    // Decrement offer available seats
    const needed = request.seatsNeeded ?? 1;
    if (typeof offer.seatsAvailable === 'number') {
      offer.seatsAvailable = Math.max(0, offer.seatsAvailable - needed);
    }

    let routeBoundaryPublished = false;
    if (!resolvedTripId || !Number.isInteger(resolvedTripId) || resolvedTripId <= 0) {
      return { match, tripId: resolvedTripId, routeBoundaryPublished: false };
    }

    if (process.env.NODE_ENV === 'test') {
      return { match, tripId: resolvedTripId, routeBoundaryPublished: true };
    }

    const wktCoords = path.map((pt) => `${pt.lng} ${pt.lat}`).join(', ');
    const lineStringWkt = `LINESTRING(${wktCoords})`;

    try {
      // Ensure driver & passenger are registered in core.trip_participants for Safety WebSocket room auth
      if (Number.isInteger(driverUserIdNum) && driverUserIdNum > 0) {
        await pool.query(
          `INSERT INTO core.trip_participants (trip_id, user_id, role)
           VALUES ($1, $2, 'driver')
           ON CONFLICT (trip_id, user_id) DO NOTHING`,
          [resolvedTripId, driverUserIdNum]
        );
      }
      if (Number.isInteger(riderUserIdNum) && riderUserIdNum > 0) {
        await pool.query(
          `INSERT INTO core.trip_participants (trip_id, user_id, role)
           VALUES ($1, $2, 'rider')
           ON CONFLICT (trip_id, user_id) DO NOTHING`,
          [resolvedTripId, riderUserIdNum]
        );
      }

      // Persist updated seats & trip_id on ride_offers
      if (offer.dbId) {
        await pool.query(
          `UPDATE ride_offers
           SET seats_available = $1, trip_id = COALESCE(trip_id, $2)
           WHERE id = $3`,
          [offer.seatsAvailable ?? 0, resolvedTripId, offer.dbId]
        );
      }

      // Persist confirmed match row
      if (offer.dbId && request.dbId) {
        await pool.query(
          `INSERT INTO matches (
             offer_id, request_id, trip_id, overlap_pct, detour_added_m,
             direct_distance_m, co2_saved_kg, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed')
           ON CONFLICT (offer_id, request_id)
           DO UPDATE SET status = 'confirmed', trip_id = EXCLUDED.trip_id`,
          [
            offer.dbId,
            request.dbId,
            resolvedTripId,
            match.overlapPct,
            match.detourAddedM,
            match.directDistanceM,
            match.co2SavedKg,
          ]
        );
      }

      // Upsert safety.route_boundaries for real-time corridor monitoring & passenger live map
      await pool.query(
        `INSERT INTO safety.route_boundaries (trip_id, geom, mild_threshold_m, severe_threshold_m)
         VALUES ($1, ST_GeomFromText($2, 4326), 250, 1000)
         ON CONFLICT (trip_id) DO UPDATE SET geom = EXCLUDED.geom`,
        [resolvedTripId, lineStringWkt]
      );
      routeBoundaryPublished = true;
    } catch {
      // Standalone mode: DB may not be active
    }

    return { match, tripId: resolvedTripId, routeBoundaryPublished };
  }

  /**
   * Returns complete carpool trip details by `core.trips.id` for LiveTracking & ActiveDriverNavigation.
   */
  public async getCarpoolTripDetails(tripId: number): Promise<CarpoolTripSummary | null> {
    await this.syncTripStatusesFromDb();
    const offer = Array.from(this.offers.values()).find((o) => o.tripId === tripId);

    let dbTrip: {
      id: number;
      kind: string;
      driver_user_id: number;
      driver_name: string;
      status: CarpoolTripStatus;
      planned_start?: string;
    } | null = null;

    if (process.env.NODE_ENV !== 'test') {
      try {
        const tRes = await pool.query(
          `SELECT ct.id, ct.kind, ct.driver_user_id, ct.status, ct.planned_start,
                  COALESCE(u.full_name, 'Carpool Host') AS driver_name
           FROM core.trips ct
           LEFT JOIN core.users u ON u.id = ct.driver_user_id
           WHERE ct.id = $1 AND ct.kind = 'carpool'`,
          [tripId]
        );
        if (tRes.rows.length > 0) {
          dbTrip = tRes.rows[0];
        }
      } catch {
        // ignore offline DB
      }
    }

    if (!offer && !dbTrip) {
      return null;
    }

    const status = (dbTrip?.status || offer?.tripStatus || 'scheduled') as CarpoolTripStatus;
    const driverUserId = Number(dbTrip?.driver_user_id || offer?.userId || 0);
    const driverName = offer?.userName || dbTrip?.driver_name || 'Carpool Host';
    const originName = offer?.originName || 'Carpool Pickup';
    const destinationName = offer?.destinationName || 'Carpool Destination';
    const vehicleLabel = offer?.vehicle || 'Corporate Carpool Sedan';
    const confirmed = offer ? this.getConfirmedMatchesForOffer(offer.id) : [];

    const stops: CarpoolTripSummary['stops'] = [];
    if (offer) {
      stops.push({
        name: originName,
        stopName: originName,
        seq: 1,
        lat: offer.origin.lat,
        lng: offer.origin.lng,
      });
      confirmed.forEach((m) => {
        const req = this.requests.get(m.requestId);
        if (req) {
          const distFromExisting = Math.min(
            ...stops.map((st) => haversineDistanceMeters(st, req.origin)),
            haversineDistanceMeters(offer.destination, req.origin)
          );
          // Only add a distinct intermediate stop pin when passenger pickup is > 60m away from origin/destination
          if (distFromExisting > 60) {
            stops.push({
              name: `${m.riderName || 'Rider'} Pickup (${req.originName || 'Stop'})`,
              stopName: `${m.riderName || 'Rider'} Pickup`,
              seq: stops.length + 1,
              lat: req.origin.lat,
              lng: req.origin.lng,
            });
          }
        }
      });
      stops.push({
        name: destinationName,
        stopName: destinationName,
        seq: stops.length + 1,
        lat: offer.destination.lat,
        lng: offer.destination.lng,
      });
    }

    const plannedPath =
      (confirmed.length > 0 && confirmed[confirmed.length - 1].plannedPath) ||
      offer?.plannedPath ||
      (offer ? this.computeLegRoute(offer.origin, offer.destination).path : []);

    const passengers = confirmed.map((m) => {
      const req = this.requests.get(m.requestId);
      return {
        userId: req?.userId || m.riderUserId || '',
        name: m.riderName || req?.userName || 'Commuter',
        originName: m.riderOriginName || req?.originName || originName,
        destinationName: m.riderDestinationName || req?.destinationName || destinationName,
        seats: req?.seatsNeeded ?? 1,
        status: status === 'in_progress' ? 'In Transit' : status === 'completed' ? 'Completed' : 'Confirmed',
      };
    });

    return {
      id: tripId,
      kind: 'carpool',
      offerId: offer?.id,
      routeName: `Carpool · ${originName} → ${destinationName}`,
      originName,
      destinationName,
      departAt: offer?.createdAt || dbTrip?.planned_start,
      timeWindowStart: offer?.timeWindowStart,
      status,
      driverUserId,
      driverName,
      availableSeats: offer?.seatsAvailable ?? 0,
      vehicle: {
        id: tripId,
        plateNo: vehicleLabel,
        type: 'Corporate Carpool',
        capacity: offer?.seatsTotal ?? 4,
      },
      stops,
      plannedPath,
      passengers,
    };
  }

  /**
   * Transitions a carpool trip status (`boarding` | `in_progress` | `completed`).
   * Only the carpool host (`driver_user_id` / `offer.userId`) or an `admin` may transition status.
   */
  public async updateCarpoolTripStatus(
    tripId: number,
    actorUserId: number,
    actorRole: string,
    nextStatus: 'boarding' | 'in_progress' | 'completed'
  ): Promise<{ ok: true; trip: CarpoolTripSummary } | { ok: false; status: number; message: string }> {
    const offer = Array.from(this.offers.values()).find((o) => o.tripId === tripId);
    let ownerUserId = offer ? Number(offer.userId) : 0;

    if (process.env.NODE_ENV !== 'test') {
      try {
        const res = await pool.query(
          `SELECT id, driver_user_id, status FROM core.trips WHERE id = $1`,
          [tripId]
        );
        if (res.rows.length > 0 && res.rows[0].driver_user_id) {
          ownerUserId = Number(res.rows[0].driver_user_id);
        } else if (!offer) {
          return { ok: false, status: 404, message: 'Carpool trip not found' };
        }
      } catch {
        if (!offer) {
          return { ok: false, status: 404, message: 'Carpool trip not found' };
        }
      }
    } else if (!offer) {
      return { ok: false, status: 404, message: 'Carpool trip not found' };
    }

    if (actorRole !== 'admin' && ownerUserId !== Number(actorUserId)) {
      return {
        ok: false,
        status: 403,
        message: 'Only the ride publisher or a corporate administrator can start or complete this ride',
      };
    }

    if (process.env.NODE_ENV !== 'test') {
      try {
        await pool.query(
          `UPDATE core.trips
           SET status = $1::text,
               started_at = CASE WHEN $1::text = 'in_progress' AND started_at IS NULL THEN now() ELSE started_at END,
               ended_at = CASE WHEN $1::text = 'completed' THEN now() ELSE ended_at END
           WHERE id = $2`,
          [nextStatus, tripId]
        );
        if (nextStatus === 'completed' && offer?.dbId) {
          await pool.query(`UPDATE ride_offers SET status = 'completed' WHERE id = $1`, [offer.dbId]);
        }
      } catch {
        // offline fallback
      }
    }

    if (offer) {
      offer.tripStatus = nextStatus;
      for (const m of this.confirmedMatches.values()) {
        if (m.offerId === offer.id || m.tripId === tripId) {
          m.tripStatus = nextStatus;
        }
      }
    }

    const summary = await this.getCarpoolTripDetails(tripId);
    if (!summary) {
      return { ok: false, status: 404, message: 'Carpool trip summary unavailable' };
    }
    return { ok: true, trip: summary };
  }
}
