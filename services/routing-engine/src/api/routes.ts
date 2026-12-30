import { EligibilityError } from '../matching/eligibility.js';
import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { RoadGraph } from '../graph/graph.js';
import { findShortestPathDijkstra } from '../routing/dijkstra.js';
import { findShortestPathAStar } from '../routing/astar.js';
import { findShortestPathBidirectional } from '../routing/bidirectional.js';
import { pool } from '../graph/db.js';
import { RouteOverlapMatcher } from '../matching/matcher.js';
import { MultiStopOptimizer } from '../matching/multiStop.js';
import { LatLng, RouteLegSummary } from '../types/index.js';
import { createRateLimiter } from './rateLimit.js';
import { requireAuth, requireVerified } from './auth.js';

export function createRouter(graph: RoadGraph): Router {
  const router = Router();
  const matcher = new RouteOverlapMatcher(2500, graph); // 2.5 km detour threshold limit
  if (process.env.NODE_ENV !== 'test') {
    void matcher.loadFromDb();
  }
  const computeRateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(process.env.ROUTING_RATE_LIMIT_PER_MIN || 120),
    keyPrefix: 'routing-compute',
  });

  const LatLngPointSchema = z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  });

  const RouteSchema = z.object({
    origin: LatLngPointSchema,
    destination: LatLngPointSchema,
    waypoints: z.array(LatLngPointSchema).optional(),
    mode: z.enum(['distance', 'time']).optional().default('distance'),
    algorithm: z.enum(['dijkstra', 'astar', 'bidirectional']).optional().default('dijkstra'),
  });

  const RideOfferSchema = z.object({
    type: z.enum(['offer', 'request']),
    userId: z.string().min(1).optional(),
    userName: z.string().max(120).optional(),
    originName: z.string().max(160).optional(),
    destinationName: z.string().max(160).optional(),
    origin: LatLngPointSchema,
    destination: LatLngPointSchema,
    timeWindowStart: z.string().optional(),
    timeWindowEnd: z.string().optional(),
    recurring: z.boolean().optional(),
    womenOnly: z.boolean().optional().default(false),
    seats: z.number().int().positive().max(12).optional().default(1),
    vehicle: z.string().max(120).optional(),
  });

  const JoinRideOfferSchema = z.object({
    userName: z.string().max(120).optional(),
    originName: z.string().max(160).optional(),
    destinationName: z.string().max(160).optional(),
    origin: LatLngPointSchema.optional(),
    destination: LatLngPointSchema.optional(),
    seats: z.number().int().positive().max(6).optional().default(1),
    womenOnly: z.boolean().optional(),
  });

  const UpdateCarpoolStatusSchema = z.object({
    status: z.enum(['boarding', 'in_progress', 'completed']),
  });

  const MultiStopSchema = z.object({
    origin: LatLngPointSchema.extend({ id: z.string().optional(), name: z.string().optional() }),
    destination: LatLngPointSchema.extend({ id: z.string().optional(), name: z.string().optional() }).optional(),
    stops: z
      .array(
        LatLngPointSchema.extend({
          id: z.string().optional(),
          name: z.string().optional(),
          riderId: z.string().optional(),
        })
      )
      .min(1)
      .max(20, 'Maximum 20 stops allowed per optimization request'),
  });

  const EvaluateMatchSchema = z.object({
    offer: z.object({
      id: z.string().min(1),
      userId: z.string().min(1),
      userName: z.string().optional(),
      origin: LatLngPointSchema,
      destination: LatLngPointSchema,
      womenOnly: z.boolean().optional(),
      seatsAvailable: z.number().int().nonnegative().optional(),
      vehicle: z.string().optional(),
    }),
    request: z.object({
      id: z.string().min(1),
      userId: z.string().min(1),
      userName: z.string().optional(),
      origin: LatLngPointSchema,
      destination: LatLngPointSchema,
      womenOnly: z.boolean().optional(),
      seatsNeeded: z.number().int().positive().optional(),
    }),
  });

  const ConfirmMatchSchema = z.object({
    offerId: z.string().min(1),
    requestId: z.string().min(1),
    tripId: z.number().int().positive().optional(),
  });

  // 1. Health check & Graph Topology (Step 1.3)
  router.get('/health', async (_req: Request, res: Response) => {
    let dbStatus = 'disconnected';
    try {
      await pool.query('SELECT 1');
      dbStatus = 'connected';
    } catch {
      dbStatus = 'offline (in-memory standalone mode active)';
    }

    res.json({
      status: 'ok',
      service: 'routing-engine',
      module: 'Module 1: Ride Matching & Custom Navigation Engine',
      author: 'Thisera WSSA (244208R)',
      db: dbStatus,
      graph: {
        nodeCount: graph.nodeCount,
        edgeCount: graph.edgeCount,
        spatialIndex: 'GiST (PostGIS) / R-Tree In-Memory',
      },
      capabilities: ['dijkstra', 'astar', 'bidirectional-astar', 'route-overlap-matcher', 'nearest-neighbour', '2-opt-optimizer'],
      timestamp: new Date().toISOString(),
    });
  });

  // 2. /route endpoint (Cost Oracle — Step 1.4 & Contract C1 Multi-Waypoint Support)
  router.post('/route', computeRateLimiter, async (req: Request, res: Response) => {
    const parseResult = RouteSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({
        error: 'Invalid request body',
        details: parseResult.error.format(),
      });
      return;
    }

    const { origin, destination, waypoints, mode, algorithm } = parseResult.data;

    try {
      const sequencePoints: LatLng[] = [origin, ...(waypoints || []), destination];
      const snappedPoints = await Promise.all(
        sequencePoints.map((pt) => RoadGraph.snapToNearestNode(pt, graph))
      );

      if (snappedPoints.some((s) => !s)) {
        res.status(404).json({
          error: 'Could not snap coordinates to road network. Make sure graph is loaded.',
        });
        return;
      }

      const validSnapped = snappedPoints as NonNullable<(typeof snappedPoints)[0]>[];
      let totalDistanceM = 0;
      let totalEtaSeconds = 0;
      let totalNodesExpanded = 0;
      const combinedPath: LatLng[] = [];
      const combinedNodePath: string[] = [];
      const legs: RouteLegSummary[] = [];

      for (let i = 0; i < validSnapped.length - 1; i++) {
        const fromSnap = validSnapped[i];
        const toSnap = validSnapped[i + 1];

        const legResult =
          algorithm === 'bidirectional'
            ? findShortestPathBidirectional(graph, fromSnap.nodeId, toSnap.nodeId, { mode })
            : algorithm === 'astar'
            ? findShortestPathAStar(graph, fromSnap.nodeId, toSnap.nodeId, { mode })
            : findShortestPathDijkstra(graph, fromSnap.nodeId, toSnap.nodeId, { mode });

        if (!legResult) {
          res.status(404).json({
            error: 'No path found between origin and destination in road network',
          });
          return;
        }

        totalDistanceM += legResult.distanceM;
        totalEtaSeconds += legResult.etaSeconds;
        totalNodesExpanded += legResult.nodesExpanded;

        if (i === 0) {
          combinedPath.push(...legResult.path);
          combinedNodePath.push(...legResult.nodePath);
        } else {
          combinedPath.push(...legResult.path.slice(1));
          combinedNodePath.push(...legResult.nodePath.slice(1));
        }

        legs.push({
          from: sequencePoints[i],
          to: sequencePoints[i + 1],
          distanceM: legResult.distanceM,
          etaSeconds: legResult.etaSeconds,
          nodeCount: legResult.nodePath.length,
          nodesExpanded: legResult.nodesExpanded,
        });
      }

      res.json({
        algorithm,
        mode,
        distanceM: Math.round(totalDistanceM * 100) / 100,
        etaSeconds: Math.round(totalEtaSeconds * 100) / 100,
        path: combinedPath,
        nodeCount: combinedNodePath.length,
        nodesExpanded: totalNodesExpanded,
        snappedOrigin: validSnapped[0],
        snappedDestination: validSnapped[validSnapped.length - 1],
        ...(waypoints && waypoints.length > 0 ? { legs } : {}),
      });
    } catch (err) {
      console.error('[Route API] Error computing route:', err);
      res.status(500).json({ error: 'Internal server error while computing route' });
    }
  });

  // 3. /rides endpoint — Create & List Ride Offers and Requests (Step 3.4)
  function matchingError(res: Response, error: unknown) {
    if (error instanceof EligibilityError)
      return res.status(403).json({ error: 'Check account eligibility for this ride.' });
    return res.status(503).json({ error: 'Matching unavailable. Please retry.' });
  }
  router.post('/rides', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
    const parseResult = RideOfferSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid ride submission', details: parseResult.error.format() });
      return;
    }

    const data = parseResult.data;
    const authenticatedUserId = String(req.user!.userId);
    const id = `${data.type}-${crypto.randomUUID()}`;

    if (data.type === 'offer') {
      const womenOnlyResolved = await matcher.resolveWomenOnlyPreference(authenticatedUserId, data.womenOnly);
      const offer = await matcher.persistOfferToDb({
        id,
        userId: authenticatedUserId,
        userName: data.userName || 'Corporate Driver',
        originName: data.originName,
        destinationName: data.destinationName,
        origin: data.origin,
        destination: data.destination,
        timeWindowStart: data.timeWindowStart || '08:00 AM',
        recurring: data.recurring,
        womenOnly: womenOnlyResolved,
        seatsAvailable: data.seats,
        seatsTotal: data.seats,
        vehicle: data.vehicle || 'Corporate Carpool Sedan',
      });
      res.status(201).json({ message: 'Ride offer published successfully', data: offer });
    } else {
      const womenOnlyResolved = await matcher.resolveWomenOnlyPreference(authenticatedUserId, data.womenOnly);
      const request = await matcher.persistRequestToDb({
        id,
        userId: authenticatedUserId,
        userName: data.userName || 'Commuter Employee',
        originName: data.originName,
        destinationName: data.destinationName,
        origin: data.origin,
        destination: data.destination,
        timeWindowStart: data.timeWindowStart || '08:00 AM',
        womenOnly: womenOnlyResolved,
        seatsNeeded: data.seats,
      });
      res.status(201).json({ message: 'Ride request published successfully', data: request });
    }
    } catch (error) { matchingError(res, error); }
  });

  router.get('/rides', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
    await matcher.syncTripStatusesFromDb();
    const uid = String(req.user!.userId);
    const view = await matcher.eligibleSnapshot(String(req.user!.userId));
    const publicOffers = view.getPublicOffers();
    const publicRequests = view.getPublicRequests();
    const myOffers = publicOffers.filter((o) => String(o.userId) === uid);
    const myMatches = view.getConfirmedMatchesForUser(uid);

    res.json({
      offers: publicOffers,
      requests: publicRequests,
      myOffers,
      myMatches,
    });
    } catch (error) { matchingError(res, error); }
  });

  // 3b. Direct 1-click Join on a Published Carpool Offer
  router.post('/rides/:offerId/join', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
    const { offerId } = req.params;
    const view = await matcher.eligibleSnapshot(String(req.user!.userId));
    const offer = view.getOfferById(offerId);
    if (!offer) {
      res.status(404).json({ error: { code: 'OFFER_NOT_FOUND', message: 'Published ride offer not found' } });
      return;
    }

    const authenticatedUserId = String(req.user!.userId);
    if (String(offer.userId) === authenticatedUserId) {
      res.status(400).json({
        error: {
          code: 'CANNOT_JOIN_OWN_RIDE',
          message: 'You published this ride offer. Switch to another passenger account to join it, or click Start Ride to begin driving.',
        },
      });
      return;
    }

    const parseResult = JoinRideOfferSchema.safeParse(req.body || {});
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid join parameters', details: parseResult.error.format() });
      return;
    }

    const data = parseResult.data;
    const reqOrigin = data.origin || offer.origin;
    const reqDest = data.destination || offer.destination;
    const womenOnlyFlag =
      data.womenOnly !== undefined
        ? data.womenOnly
        : Boolean(offer.womenOnly) || (await matcher.resolveWomenOnlyPreference(authenticatedUserId, false));

    // Reuse existing request by same user for same offer if already confirmed
    const existingUserMatches = matcher.getConfirmedMatchesForUser(authenticatedUserId);
    const alreadyJoined = existingUserMatches.find(
      (m) => m.offerId === offerId && m.riderUserId === authenticatedUserId
    );
    if (alreadyJoined) {
      res.status(200).json({
        message: 'You have already joined this carpool ride.',
        match: alreadyJoined,
        tripId: alreadyJoined.tripId ?? offer.tripId,
        routeBoundaryPublished: true,
      });
      return;
    }

    const requestObj = await matcher.persistRequestToDb({
      id: `request-${crypto.randomUUID()}`,
      userId: authenticatedUserId,
      userName: data.userName || undefined,
      originName: data.originName || (data.origin ? undefined : offer.originName),
      destinationName: data.destinationName || (data.destination ? undefined : offer.destinationName),
      origin: reqOrigin,
      destination: reqDest,
      timeWindowStart: offer.timeWindowStart || '08:00 AM',
      womenOnly: womenOnlyFlag,
      seatsNeeded: data.seats,
    });

    const confirmed = await matcher.confirmMatch(offer.id, requestObj.id, offer.tripId, authenticatedUserId);
    if (!confirmed) {
      res.status(422).json({
        error: {
          code: 'MATCH_CONSTRAINTS_VIOLATED',
          message:
            (offer.seatsAvailable ?? 0) < data.seats
              ? 'Not enough seats remaining on this carpool ride.'
              : 'Pickup/drop-off exceeds the 2,500m detour limit or women-only preference does not match.',
        },
      });
      return;
    }

    res.status(200).json({
      message: 'Joined carpool ride! You can track the rider live as soon as the ride starts.',
      match: confirmed.match,
      tripId: confirmed.tripId,
      routeBoundaryPublished: confirmed.routeBoundaryPublished,
    });
    } catch (error) { matchingError(res, error); }
  });

  // 3c. Carpool Trip Details & Lifecycle Status Transition (Start Ride / Complete Ride)
  router.get('/rides/trips/:tripId', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
    const tripId = parseInt(req.params.tripId, 10);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      res.status(400).json({ error: { code: 'INVALID_TRIP_ID', message: 'Valid integer tripId is required' } });
      return;
    }
    const access = await pool.query(`SELECT 1 FROM core.trips t JOIN core.users u ON u.id=$2
      AND u.company_id=t.company_id AND u.corporate_verified
      WHERE t.id=$1 AND t.kind='carpool' AND (u.role='admin' OR t.driver_user_id=u.id
      OR EXISTS(SELECT FROM core.trip_participants WHERE trip_id=t.id AND user_id=u.id))`,
      [tripId, req.user!.userId]);
    if (!access.rowCount) return res.sendStatus(404);
    const details = await matcher.getCarpoolTripDetails(tripId);
    if (!details) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Carpool trip not found' } });
      return;
    }
    res.status(200).json({ trip: details });
    } catch (error) { matchingError(res, error); }
  });

  router.patch('/rides/trips/:tripId/status', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
    const tripId = parseInt(req.params.tripId, 10);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      res.status(400).json({ error: { code: 'INVALID_TRIP_ID', message: 'Valid integer tripId is required' } });
      return;
    }
    const parsed = UpdateCarpoolStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'status must be boarding, in_progress, or completed' } });
      return;
    }

    const access = await pool.query(`SELECT 1 FROM core.trips t JOIN core.users u ON u.id=$2
      AND u.company_id=t.company_id AND u.corporate_verified
      WHERE t.id=$1 AND t.kind='carpool' AND (u.role='admin' OR t.driver_user_id=u.id)`,
      [tripId, req.user!.userId]);
    if (!access.rowCount) return res.sendStatus(403);
    const result = await matcher.updateCarpoolTripStatus(
      tripId,
      Number(req.user!.userId),
      req.user!.role,
      parsed.data.status
    );
    if (!result.ok) {
      res.status(result.status).json({ error: { code: 'CARPOOL_STATUS_ERROR', message: result.message } });
      return;
    }
    res.status(200).json({
      message: `Carpool ride is now ${result.trip.status.replace('_', ' ')}`,
      trip: result.trip,
    });
    } catch (error) { matchingError(res, error); }
  });

  // 4. /matches endpoint — Ranked Candidate Matches with Detour Limit (Step 3.3 & 3.4)
  router.get(
    '/matches',
    requireAuth,
    requireVerified,
    computeRateLimiter,
    async (req: Request, res: Response) => {
      try {
        const actor = String(req.user!.userId);
        const view = await matcher.eligibleSnapshot(actor);
        const { requestId, offerId, rideId, greedy } = req.query;
        const targetRideId = (rideId || requestId) as string | undefined;

        const target = targetRideId || (offerId as string);
        if (target && (view.getOfferById(target) ?? view.getRequestById(target))?.userId !== actor)
          return res.sendStatus(403);
        const mine = (m: { offerId: string; requestId: string }) =>
          view.getOfferById(m.offerId)?.userId === actor ||
          view.getRequestById(m.requestId)?.userId === actor;
        if (targetRideId) {
          const asRequest = view.findMatchesForRequest(targetRideId);
          if (asRequest.length > 0 || view.getRequestById(targetRideId)) {
            res.json({
              requestId: targetRideId,
              matchesCount: asRequest.length,
              matches: asRequest,
            });
            return;
          }
          const asOffer = view.findMatchesForOffer(targetRideId);
          res.json({
            offerId: targetRideId,
            matchesCount: asOffer.length,
            matches: asOffer,
          });
          return;
        }

        if (offerId) {
          const matches = view.findMatchesForOffer(offerId as string);
          res.json({
            offerId,
            matchesCount: matches.length,
            matches,
          });
          return;
        }

        if (greedy === 'true') {
          const selected = view.greedySelectAllMatches().filter(mine);
          res.json({
            strategy: 'greedy-overlap-selection',
            matchesCount: selected.length,
            matches: selected,
          });
          return;
        }

        if (req.query.mine === 'true') {
          const confirmed = view.getConfirmedMatchesForUser(actor);
          const candidates = view.getRequests().filter(r => r.userId === actor)
            .flatMap(r => view.findMatchesForRequest(r.id));
          const unique = new Map([...confirmed, ...candidates].map(m => [`${m.offerId}:${m.requestId}`, m]));
          return res.json({ matches: [...unique.values()], matchesCount: unique.size });
        }
        // Default: Return matches for all active requests
        const allMatches = view
          .getRequests()
          .flatMap((r) => view.findMatchesForRequest(r.id))
          .filter(mine);
        res.json({
          matchesCount: allMatches.length,
          matches: allMatches,
        });
      } catch (error) {
        matchingError(res, error);
      }
    }
  );

  router.post('/matches', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
      const parseResult = EvaluateMatchSchema.safeParse(req.body);
      if (!parseResult.success) {
        res
          .status(400)
          .json({
            error: 'Invalid offer/request match evaluation payload',
            details: parseResult.error.format(),
          });
        return;
      }

      const { offer, request } = parseResult.data;
      const actor = String(req.user!.userId);
      if (![offer.userId, request.userId].includes(actor)) return res.sendStatus(403);
      const view = await matcher.eligibleSnapshot(actor, [offer], [request]);
      const evaluation = view.findMatchesForRequest(request.id)[0];
      if (!evaluation) {
        res.status(200).json({
          matched: false,
          reason: 'Detour threshold exceeded (> 2,500m) or incompatible gender preference filter',
        });
        return;
      }

      res.json({
        matched: true,
        match: evaluation,
      });
    } catch (error) {
      matchingError(res, error);
    }
  });

  // 4b. Confirm match & publish route_boundaries to Module 4 Safety (Contract C2)
  router.post('/matches/confirm', requireAuth, requireVerified, async (req: Request, res: Response) => {
    try {
      const parseResult = ConfirmMatchSchema.safeParse(req.body);
      if (!parseResult.success) {
        res
          .status(400)
          .json({
            error: 'Provide offerId, requestId and optionally a scheduled carpool tripId',
            details: parseResult.error.format(),
          });
        return;
      }

      const { offerId, requestId, tripId } = parseResult.data;
      const result = await matcher.confirmMatch(offerId, requestId, tripId, String(req.user!.userId));
      if (!result) {
        res.status(404).json({
          error: 'Could not confirm match: offer/request not found or constraints violated',
        });
        return;
      }

      res.status(200).json({
        message: 'Match confirmed and planned route boundary published for Module 4 anomaly monitoring',
        match: result.match,
        tripId: result.tripId,
        routeBoundaryPublished: result.routeBoundaryPublished,
      });
    } catch (error) {
      matchingError(res, error);
    }
  });

  // 5. /multi-stop/order endpoint — NN + 2-opt Tour Optimization (Step 3.1 & 3.2)
  router.post('/multi-stop/order', requireAuth, computeRateLimiter, (req: Request, res: Response) => {
    const parseResult = MultiStopSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid multi-stop parameters', details: parseResult.error.format() });
      return;
    }

    const { origin, destination, stops } = parseResult.data;
    const originPoint = { id: origin.id || 'origin', name: origin.name || 'Origin', lat: origin.lat, lng: origin.lng };
    const destPoint = destination
      ? { id: destination.id || 'dest', name: destination.name || 'Destination', lat: destination.lat, lng: destination.lng }
      : undefined;
    const stopPoints = stops.map((s, idx) => ({
      id: s.id || `stop-${idx + 1}`,
      name: s.name || `Waypoint ${idx + 1}`,
      lat: s.lat,
      lng: s.lng,
      riderId: s.riderId,
    }));

    const result = MultiStopOptimizer.optimizeMultiStopTour(originPoint, stopPoints, destPoint, graph);
    res.json({
      algorithm: 'Nearest-Neighbour + 2-opt Heuristic',
      ...result,
    });
  });

  // 6. GeoJSON export for Map Plot (Figure 6.3)
  router.get('/graph-geojson', requireAuth, computeRateLimiter, async (_req: Request, res: Response) => {
    try {
      const edgeFeatures: any[] = [];
      const nodeFeatures: any[] = [];

      for (const [nodeId, loc] of graph.nodes.entries()) {
        nodeFeatures.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [loc.lng, loc.lat] },
          properties: { id: nodeId },
        });

        const neighbors = graph.getNeighbors(nodeId);
        for (const neighbor of neighbors) {
          const targetLoc = graph.getNode(neighbor.targetNodeId);
          if (targetLoc) {
            edgeFeatures.push({
              type: 'Feature',
              geometry: {
                type: 'LineString',
                coordinates: [
                  [loc.lng, loc.lat],
                  [targetLoc.lng, targetLoc.lat],
                ],
              },
              properties: {
                source: nodeId,
                target: neighbor.targetNodeId,
                distanceM: neighbor.distanceM,
                speedKmh: neighbor.speedKmh,
                isOneway: neighbor.isOneway,
              },
            });
          }
        }
      }

      res.json({
        type: 'FeatureCollection',
        metadata: {
          nodeCount: nodeFeatures.length,
          edgeCount: edgeFeatures.length,
          crs: 'EPSG:4326',
        },
        features: [...edgeFeatures, ...nodeFeatures],
      });
    } catch (err) {
      console.error('[GeoJSON] Error generating GeoJSON:', err);
      res.status(500).json({ error: 'Failed to generate graph GeoJSON' });
    }
  });

  // 7. OpenAPI Specification
  router.get('/openapi.json', (_req: Request, res: Response) => {
    res.json({
      openapi: '3.0.3',
      info: {
        title: 'Corporate Shuttle — Module 1 Navigation & Routing Engine',
        version: '1.0.0',
        description: 'Custom Dijkstra & A* routing engine, ride matcher, and multi-stop 2-opt optimizer (Thisera WSSA - 244208R).',
      },
      servers: [
        { url: 'http://localhost:3000', description: 'Local Routing Engine' },
        { url: 'http://localhost:8080', description: 'Gateway Edge' },
      ],
      paths: {
        '/route': {
          post: {
            tags: ['Routing'],
            summary: 'Compute optimal route between origin and destination (supports ordered waypoints)',
            description: 'Snaps GPS coordinates and computes optimal path using Dijkstra or A* search.',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['origin', 'destination'],
                    properties: {
                      origin: {
                        type: 'object',
                        properties: { lat: { type: 'number', example: 6.9344 }, lng: { type: 'number', example: 79.8428 } },
                        required: ['lat', 'lng'],
                      },
                      destination: {
                        type: 'object',
                        properties: { lat: { type: 'number', example: 6.7969 }, lng: { type: 'number', example: 79.9018 } },
                        required: ['lat', 'lng'],
                      },
                      waypoints: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                          required: ['lat', 'lng'],
                        },
                      },
                      mode: { type: 'string', enum: ['distance', 'time'], default: 'distance' },
                      algorithm: { type: 'string', enum: ['dijkstra', 'astar', 'bidirectional'], default: 'dijkstra' },
                    },
                  },
                },
              },
            },
            responses: {
              '200': { description: 'Route calculated successfully' },
            },
          },
        },
        '/rides': {
          get: { tags: ['Matching'], summary: 'List active ride offers and commuter requests (requires Bearer JWT)' },
          post: { tags: ['Matching'], summary: 'Publish a ride offer or ride request (requires Bearer JWT)' },
        },
        '/matches': {
          get: { tags: ['Matching'], summary: 'Get ranked candidate matches for a ride request or offer (requires Bearer JWT)' },
          post: { tags: ['Matching'], summary: 'Evaluate match overlap, detour added, and gender filters (requires Bearer JWT)' },
        },
        '/matches/confirm': {
          post: { tags: ['Matching'], summary: 'Confirm a candidate match and publish trip route boundary (requires Bearer JWT)' },
        },
        '/multi-stop/order': {
          post: { tags: ['Multi-Stop'], summary: 'Optimize visiting order of up to 20 pickup stops using NN + 2-opt (requires Bearer JWT)' },
        },
        '/graph-geojson': {
          get: { tags: ['System'], summary: 'Export road network graph as GeoJSON (requires Bearer JWT)' },
        },
        '/health': {
          get: { tags: ['System'], summary: 'Health check and graph topology statistics' },
        },
      },
    });
  });

  // 8. Swagger UI Endpoint (Figure 6.5)
  router.get('/docs', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Module 1 Routing Engine — Swagger UI</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.11.0/swagger-ui.css" />
  <style>
    body { margin: 0; background: #0f172a; color: #f8fafc; font-family: Inter, system-ui, sans-serif; }
    .topbar { display: none !important; }
    .header-banner {
      background: linear-gradient(135deg, #1e293b, #0f172a);
      border-bottom: 1px solid #334155;
      padding: 16px 32px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .header-title { font-size: 20px; font-weight: 700; color: #38bdf8; display: flex; align-items: center; gap: 10px; }
    .header-badge { background: #0369a1; color: #e0f2fe; padding: 4px 10px; border-radius: 9999px; font-size: 12px; font-weight: 600; }
    .swagger-ui { filter: invert(88%) hue-rotate(180deg); }
    .swagger-ui .wrapper { max-width: 1200px; padding: 24px; }
  </style>
</head>
<body>
  <div class="header-banner">
    <div class="header-title">
      <span>🚗 Module 1: Navigation, Matching & Multi-Stop Engine</span>
      <span class="header-badge">Thisera WSSA - 244208R</span>
    </div>
    <div style="font-size: 13px; color: #94a3b8;">
      Corporate Employee Shuttle Platform &bull; Stack Kings Group 05
    </div>
  </div>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5.11.0/swagger-ui-bundle.js"></script>
  <script>
    window.onload = function() {
      SwaggerUIBundle({
        url: "/openapi.json",
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis],
        layout: "BaseLayout",
        defaultModelsExpandDepth: 1,
        docExpansion: "full"
      });
    };
  </script>
</body>
</html>`);
  });

  // 9. Interactive Road Graph Map Plot (Figure 6.3)
  router.get('/map', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Figure 6.3: Colombo Road Graph Network Map Plot</title>
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: 'Plus Jakarta Sans', sans-serif; background: #090d16; color: #f1f5f9; overflow: hidden; height: 100vh; width: 100vw; }
    #map { height: 100vh; width: 100vw; background: #0b1120; }
    .overlay-panel {
      position: absolute; top: 20px; left: 20px; z-index: 1000;
      background: rgba(15, 23, 42, 0.94); backdrop-filter: blur(12px);
      border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 16px;
      padding: 20px 24px; max-width: 440px; box-shadow: 0 20px 40px rgba(0,0,0,0.6);
    }
    .badge { display: inline-flex; align-items: center; background: rgba(14, 165, 233, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.4); padding: 4px 10px; border-radius: 9999px; font-size: 11px; font-weight: 700; margin-bottom: 8px; }
    h1 { font-size: 18px; font-weight: 800; color: #ffffff; margin-bottom: 4px; }
    p.subtitle { font-size: 12px; color: #94a3b8; margin-bottom: 14px; }
    .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 14px; }
    .stat-box { background: rgba(30, 41, 59, 0.7); border: 1px solid rgba(148, 163, 184, 0.15); border-radius: 10px; padding: 10px; }
    .stat-label { font-size: 10px; font-weight: 600; color: #94a3b8; text-transform: uppercase; margin-bottom: 2px; }
    .stat-value { font-family: 'JetBrains Mono', monospace; font-size: 20px; font-weight: 700; color: #38bdf8; }
    .btn-action { width: 100%; background: #0284c7; color: #ffffff; border: none; padding: 10px; border-radius: 8px; font-weight: 700; font-size: 12px; cursor: pointer; transition: all 0.2s; }
    .btn-action:hover { background: #0369a1; }
  </style>
</head>
<body>
  <div id="map"></div>
  <div class="overlay-panel">
    <div class="badge">Figure 6.3 &bull; Module 1 Evaluation (Thisera WSSA)</div>
    <h1>Colombo Road Graph Network</h1>
    <p class="subtitle">OpenStreetMap Colombo Arterial Network with Dijkstra & A* Shortest Path Evaluation.</p>
    <div class="stats-grid">
      <div class="stat-box">
        <div class="stat-label">Road Vertices</div>
        <div class="stat-value" id="node-count">${graph.nodeCount}</div>
      </div>
      <div class="stat-box">
        <div class="stat-label">Road Segments</div>
        <div class="stat-value" id="edge-count">${graph.edgeCount}</div>
      </div>
    </div>
    <button class="btn-action" id="btn-demo-route">⚡ Overlay Live A* Route (Fort ➔ Moratuwa)</button>
  </div>

  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <script>
    const map = L.map('map', { zoomControl: false }).setView([6.88, 79.88], 12);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri'
    }).addTo(map);

    let routeLayer = null;

    fetch('/graph-geojson')
      .then(r => r.json())
      .then(data => {
        L.geoJSON(data, {
          style: () => ({ color: '#0d631b', weight: 3.5, opacity: 0.8 }),
          pointToLayer: (feature, latlng) => L.circleMarker(latlng, { radius: 4, fillColor: '#0284c7', color: '#ffffff', weight: 1.5, fillOpacity: 0.9 })
        }).addTo(map);
      });

    document.getElementById('btn-demo-route').addEventListener('click', () => {
      fetch('/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origin: { lat: 6.9344, lng: 79.8428 },
          destination: { lat: 6.7969, lng: 79.9018 },
          algorithm: 'astar',
          mode: 'distance'
        })
      })
      .then(r => r.json())
      .then(res => {
        if (routeLayer) map.removeLayer(routeLayer);
        const latlngs = res.path.map(p => [p.lat, p.lng]);
        routeLayer = L.polyline(latlngs, { color: '#ba1a1a', weight: 6, opacity: 0.95 }).addTo(map);
        map.fitBounds(routeLayer.getBounds(), { padding: [60, 60] });
      });
    });
  </script>
</body>
</html>`);
  });

  return router;
}
