import { profiles, EligibilityError, resolvePreference } from './eligibility.js';
import { LatLng } from '../types/index.js';
import { RoadGraph } from '../graph/graph.js';
import { findShortestPathAStar } from '../routing/astar.js';
import { haversineDistanceMeters } from '../routing/haversine.js';
import { pool } from '../graph/db.js';

export interface RideOffer {
  id: string;
  userId: string;
  userName?: string;
  origin: LatLng;
  destination: LatLng;
  timeWindowStart?: string;
  timeWindowEnd?: string;
  recurring?: boolean;
  womenOnly?: boolean;
  seatsAvailable?: number;
  vehicle?: string;
  createdAt?: string;
}

export interface RideRequest {
  id: string;
  userId: string;
  userName?: string;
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
  driverName?: string;
  riderName?: string;
  directDistanceM: number;
  detourAddedM: number;
  overlapPct: number;
  co2SavedKg: number;
  status: 'proposed' | 'confirmed' | 'rejected';
  driverVehicle?: string;
  plannedPath?: LatLng[];
}

export class RouteOverlapMatcher {
  private detourLimitMeters: number;
  private graph?: RoadGraph;
  private offers: Map<string, RideOffer> = new Map();
  private requests: Map<string, RideRequest> = new Map();

  constructor(detourLimitMeters: number = 2500, graph?: RoadGraph) {
    this.detourLimitMeters = detourLimitMeters;
    this.graph = graph;
  }

  public setGraph(graph: RoadGraph): void {
    this.graph = graph;
  }

  public getDetourLimitMeters(): number {
    return this.detourLimitMeters;
  }

  public setDetourLimitMeters(limitM: number): void {
    this.detourLimitMeters = limitM;
  }

  /**
   * Hydrate persisted ride offers & requests from PostgreSQL on service startup.
   */
  public async loadFromDb(): Promise<void> {
    try {
      const offersRes = await pool.query(
        `SELECT id, user_id, ST_Y(origin::geometry) AS o_lat, ST_X(origin::geometry) AS o_lng,
                ST_Y(destination::geometry) AS d_lat, ST_X(destination::geometry) AS d_lng,
                recurring, women_only, seats_available, created_at
         FROM ride_offers
         ORDER BY created_at DESC LIMIT 200`
      );
      for (const row of offersRes.rows) {
        this.addOffer({
          id: `offer-db-${row.id}`,
          userId: String(row.user_id),
          origin: { lat: parseFloat(row.o_lat), lng: parseFloat(row.o_lng) },
          destination: { lat: parseFloat(row.d_lat), lng: parseFloat(row.d_lng) },
          recurring: Boolean(row.recurring),
          womenOnly: Boolean(row.women_only),
          seatsAvailable: row.seats_available,
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
        });
      }

      const reqsRes = await pool.query(
        `SELECT id, user_id, ST_Y(origin::geometry) AS o_lat, ST_X(origin::geometry) AS o_lng,
                ST_Y(destination::geometry) AS d_lat, ST_X(destination::geometry) AS d_lng,
                women_only,seats_needed,created_at
         FROM ride_requests q WHERE NOT EXISTS (SELECT FROM matches m WHERE m.request_id=q.id AND m.status='confirmed')
         ORDER BY created_at DESC LIMIT 200`
      );
      for (const row of reqsRes.rows) {
        this.addRequest({
          id: `request-db-${row.id}`,
          userId: String(row.user_id),
          origin: { lat: parseFloat(row.o_lat), lng: parseFloat(row.o_lng) },
          destination: { lat: parseFloat(row.d_lat), lng: parseFloat(row.d_lng) },
          seatsNeeded: row.seats_needed,
          womenOnly: row.women_only,
          createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
        });
      }
    } catch {
      // Standalone mode without ride_offers/ride_requests tables
    }
  }

  public addOffer(offer: RideOffer): void {
    this.offers.set(offer.id, {
      ...offer,
      createdAt: offer.createdAt || new Date().toISOString(),
    });
  }

  public addRequest(req: RideRequest): void {
    this.requests.set(req.id, {
      ...req,
      createdAt: req.createdAt || new Date().toISOString(),
    });
  }

  /**
   * Persist ride offer to PostGIS `ride_offers` table when database is available.
   */
  public async persistOfferToDb(offer: RideOffer): Promise<void> {
    const parsedId = Number(offer.userId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      throw new EligibilityError();
    }
    const result = await pool.query(
      `INSERT INTO ride_offers (user_id, origin, destination, recurring, women_only,seats_available)
         VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326), ST_SetSRID(ST_MakePoint($4, $5), 4326), $6, $7,$8) RETURNING id`,
      [
        parsedId,
        offer.origin.lng,
        offer.origin.lat,
        offer.destination.lng,
        offer.destination.lat,
        Boolean(offer.recurring),
        Boolean(offer.womenOnly),
        offer.seatsAvailable ?? 1,
      ]
    );
    offer.id = 'offer-db-' + result.rows[0].id;
    this.addOffer(offer);
  }

  /**
   * Persist ride request to PostGIS `ride_requests` table when database is available.
   */
  public async persistRequestToDb(req: RideRequest): Promise<void> {
    const parsedId = Number(req.userId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      throw new EligibilityError();
    }
    const result = await pool.query(
      `INSERT INTO ride_requests (user_id, origin, destination,women_only,seats_needed)
         VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326), ST_SetSRID(ST_MakePoint($4, $5), 4326),$6,$7) RETURNING id`,
      [
        parsedId,
        req.origin.lng,
        req.origin.lat,
        req.destination.lng,
        req.destination.lat,
        Boolean(req.womenOnly),
        req.seatsNeeded ?? 1,
      ]
    );
    req.id = 'request-db-' + result.rows[0].id;
    this.addRequest(req);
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

  /**
   * Privacy Masking (Section 7 Security Checklist):
   * Snaps/rounds coordinates to the nearest road node (or ~150m grid) so a commuter's
   * exact home GPS coordinate is never exposed to other users in /rides or /matches.
   */
  public maskHomeCoordinate(point: LatLng): LatLng {
    const activeGraph = this.graph ?? RoadGraph.activeInstance;
    if (activeGraph && activeGraph.nodeCount > 0) {
      let closest: LatLng | null = null;
      let minDist = Infinity;
      for (const loc of activeGraph.nodes.values()) {
        const d = haversineDistanceMeters(point, loc);
        if (d < minDist) {
          minDist = d;
          closest = loc;
        }
      }
      if (closest && minDist <= 2500) {
        return { lat: closest.lat, lng: closest.lng };
      }
    }
    // ~150m grid rounding fallback (3 decimal places ~ 111m)
    return {
      lat: Number(point.lat.toFixed(3)),
      lng: Number(point.lng.toFixed(3)),
    };
  }

  public getPublicOffers(): RideOffer[] {
    return this.getOffers().map((o) => ({
      ...o,
      womenOnly: undefined,
      origin: this.maskHomeCoordinate(o.origin),
      destination: this.maskHomeCoordinate(o.destination),
    }));
  }

  public getPublicRequests(): RideRequest[] {
    return this.getRequests().map((r) => ({
      ...r,
      womenOnly: undefined,
      origin: this.maskHomeCoordinate(r.origin),
      destination: this.maskHomeCoordinate(r.destination),
    }));
  }

  public resolveWomenOnlyPreference = resolvePreference;

  /**
   * Computes road-network distance and polyline between two coordinates using A*,
   * falling back to Haversine straight-line distance when nodes are not snapped.
   */
  public computeLegRoute(from: LatLng, to: LatLng): { distanceM: number; path: LatLng[] } {
    const activeGraph = this.graph ?? RoadGraph.activeInstance;
    if (activeGraph && activeGraph.nodeCount > 0) {
      let startNode: string | null = null;
      let endNode: string | null = null;
      let minStart = Infinity;
      let minEnd = Infinity;

      for (const [nodeId, loc] of activeGraph.nodes.entries()) {
        const d1 = haversineDistanceMeters(from, loc);
        if (d1 < minStart) {
          minStart = d1;
          startNode = nodeId;
        }
        const d2 = haversineDistanceMeters(to, loc);
        if (d2 < minEnd) {
          minEnd = d2;
          endNode = nodeId;
        }
      }

      // Only use road-graph leg if endpoints are reasonably near the graph (within 3.5 km)
      if (startNode && endNode && minStart <= 3500 && minEnd <= 3500 && startNode !== endNode) {
        const route = findShortestPathAStar(activeGraph, startNode, endNode, { mode: 'distance' });
        if (route && route.distanceM > 0) {
          return {
            distanceM: route.distanceM + minStart * 0.2 + minEnd * 0.2,
            path: route.path,
          };
        }
      }
    }

    return {
      distanceM: haversineDistanceMeters(from, to),
      path: [from, to],
    };
  }

  /**
   * Filter candidates based on preferences (e.g., women-only filter & seat capacity).
   */
  public canMatch(offer: RideOffer, request: RideRequest): boolean {
    if (offer.userId === request.userId) return false;
    if (offer.womenOnly || request.womenOnly) {
      if (!offer.womenOnly || !request.womenOnly) {
        return false;
      }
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
  public evaluateMatch(offer: RideOffer, request: RideRequest): MatchCandidate | null {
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

    // Overlap percentage: ratio of rider's leg to combined tour minus detour penalty
    const overlapRatio = Math.min(1.0, leg2.distanceM / Math.max(1, directDistanceM));
    const overlapPct = Math.round(Math.max(10, Math.min(98, overlapRatio * 100)));

    // Net vehicle-km abated compared against solo vehicle baseline (0.171 kg CO2/km)
    const netDistanceSavedKm = Math.max(0.05, (leg2.distanceM - detourAddedM) / 1000);
    const co2SavedKg = Number((netDistanceSavedKm * 0.171).toFixed(2));

    const plannedPath: LatLng[] = [...leg1.path, ...leg2.path.slice(1), ...leg3.path.slice(1)];

    return {
      id: `match-${offer.id}-${request.id}`,
      offerId: offer.id,
      requestId: request.id,
      driverName: offer.userName || 'Verified Colleague Driver',
      riderName: request.userName || 'Commuter',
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
      const match = this.evaluateMatch(offer, request);
      if (match) {
        candidates.push(match);
      }
    }

    // Rank greedily: Highest overlap % first, then lowest detour added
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

    // Sort globally by overlapPct DESC, detourAddedM ASC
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

  // A request-scoped copy keeps private profile information out of the public ride cache.
  public async eligibleSnapshot(
    actor: string,
    offers = this.getOffers(),
    requests = this.getRequests(),
    client?: import('pg').PoolClient
  ) {
    const view = new RouteOverlapMatcher(this.detourLimitMeters, this.graph);
    const users = await profiles(
      [actor, ...offers.map((o) => o.userId), ...requests.map((r) => r.userId)],
      client
    );
    const company = users.get(actor)?.company;
    function eligible(ride: RideOffer | RideRequest) {
      const profile = users.get(ride.userId);
      return (
        profile &&
        profile.company === company &&
        (!(profile.restricted || ride.womenOnly) || profile.eligible)
      );
    }
    for (const o of offers)
      if (eligible(o)) view.addOffer({ ...o, womenOnly: o.womenOnly || users.get(o.userId)?.restricted });
    for (const r of requests)
      if (eligible(r)) view.addRequest({ ...r, womenOnly: r.womenOnly || users.get(r.userId)?.restricted });
    return view;
  }

  public async confirmMatch(offerId: string, requestId: string, tripId: number | undefined, actor: string) {
    const offer = this.offers.get(offerId),
      request = this.requests.get(requestId);
    if (!offer || !request || ![offer.userId, request.userId].includes(actor)) return null;
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const view = await this.eligibleSnapshot(actor, [offer], [request], db);
      const o = view.getOfferById(offerId),
        r = view.getRequestById(requestId);
      if (!o || !r) throw new EligibilityError();
      const offerKey = offerId.replace('offer-db-', ''),
        requestKey = requestId.replace('request-db-', '');
      const {
        rows: [capacity],
      } = await db.query('SELECT seats_available FROM ride_offers WHERE id=$1 FOR UPDATE', [offerKey]);
      if (
        !capacity ||
        (await db.query("SELECT FROM matches WHERE request_id=$1 AND status='confirmed'", [requestKey]))
          .rowCount
      )
        throw new EligibilityError();
      o.seatsAvailable = capacity.seats_available;
      const match = view.evaluateMatch(o, r);
      if (!match) throw new EligibilityError();
      // Never let a client overwrite another driver's corridor.
      const {
        rows: [trip],
      } = tripId
        ? await db.query(
            `SELECT t.id FROM core.trips t JOIN core.users u ON u.id=t.driver_user_id
        WHERE t.id=$1 AND t.kind='carpool' AND t.driver_user_id=$2 AND t.company_id=u.company_id AND t.status='scheduled'
        AND NOT EXISTS(SELECT FROM core.trip_participants WHERE trip_id=t.id AND role='rider') FOR UPDATE`,
            [tripId, o.userId]
          )
        : await db.query(
            "INSERT INTO core.trips(kind,company_id,driver_user_id) SELECT 'carpool',company_id,id FROM core.users WHERE id=$1 RETURNING id",
            [o.userId]
          );
      if (!trip) throw new EligibilityError();
      const path = match.plannedPath?.length ? match.plannedPath : [o.origin, r.destination];
      await db.query(
        `INSERT INTO safety.route_boundaries(trip_id,geom) VALUES($1,ST_SetSRID(ST_GeomFromGeoJSON($2::text),4326))
       ON CONFLICT(trip_id) DO UPDATE SET geom=excluded.geom,detector_state=NULL`,
        [trip.id, JSON.stringify({ type: 'LineString', coordinates: path.map((p) => [p.lng, p.lat]) })]
      );
      await db.query(
        "INSERT INTO core.trip_participants(trip_id,user_id,role) VALUES($1,$2,'driver'),($1,$3,'rider') ON CONFLICT DO NOTHING",
        [trip.id, o.userId, r.userId]
      );
      await db.query(
        "INSERT INTO matches(offer_id,request_id,overlap_pct,detour_added_m,status) VALUES($1,$2,$3,$4,'confirmed')",
        [offerKey, requestKey, match.overlapPct, match.detourAddedM]
      );
      const left = capacity.seats_available - (r.seatsNeeded ?? 1);
      await db.query('UPDATE ride_offers SET seats_available=$2 WHERE id=$1', [offerKey, left]);
      await db.query('COMMIT');
      offer.seatsAvailable = left;
      this.requests.delete(requestId);
      match.status = 'confirmed';
      return { match, tripId: Number(trip.id), routeBoundaryPublished: true };
    } catch (err) {
      await db.query('ROLLBACK');
      if (err instanceof EligibilityError) return null;
      throw err;
    } finally {
      db.release();
    }
  }
}
