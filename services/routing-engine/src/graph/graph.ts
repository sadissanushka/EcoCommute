import { LatLng, RoadEdge, RoadNode, SnappedPoint } from '../types/index.js';
import { pool } from './db.js';
import { haversineDistanceMeters } from '../routing/haversine.js';
import { seedColomboNetworkIntoGraph } from './seedColombo.js';

export interface GraphNeighbor {
  targetNodeId: string;
  distanceM: number;
  speedKmh: number;
  isOneway: boolean;
}

export class RoadGraph {
  public static activeInstance: RoadGraph | null = null;
  public nodes: Map<string, LatLng> = new Map();
  public adjacency: Map<string, GraphNeighbor[]> = new Map();
  public reverseAdjacency: Map<string, GraphNeighbor[]> = new Map();
  private spatialGrid: Map<string, string[]> = new Map();
  private static readonly GRID_CELL_DEG = 0.01; // ~1.1 km bucket

  constructor() {
    RoadGraph.activeInstance = this;
  }

  private static gridKey(latIdx: number, lngIdx: number): string {
    return `${latIdx}:${lngIdx}`;
  }

  private clearAll(): void {
    this.nodes.clear();
    this.adjacency.clear();
    this.reverseAdjacency.clear();
    this.spatialGrid.clear();
  }

  public addNode(node: RoadNode): void {
    this.nodes.set(node.id, { lat: node.lat, lng: node.lng });
    const latIdx = Math.floor(node.lat / RoadGraph.GRID_CELL_DEG);
    const lngIdx = Math.floor(node.lng / RoadGraph.GRID_CELL_DEG);
    const key = RoadGraph.gridKey(latIdx, lngIdx);
    const bucket = this.spatialGrid.get(key);
    if (bucket) {
      bucket.push(node.id);
    } else {
      this.spatialGrid.set(key, [node.id]);
    }
    if (!this.adjacency.has(node.id)) {
      this.adjacency.set(node.id, []);
    }
    if (!this.reverseAdjacency.has(node.id)) {
      this.reverseAdjacency.set(node.id, []);
    }
  }

  public addEdge(edge: RoadEdge): void {
    if (!this.adjacency.has(edge.source)) {
      this.adjacency.set(edge.source, []);
    }
    if (!this.reverseAdjacency.has(edge.target)) {
      this.reverseAdjacency.set(edge.target, []);
    }
    this.adjacency.get(edge.source)!.push({
      targetNodeId: edge.target,
      distanceM: edge.distanceM,
      speedKmh: edge.speedKmh,
      isOneway: edge.isOneway,
    });
    // Incoming edge for backward search: target <- source
    this.reverseAdjacency.get(edge.target)!.push({
      targetNodeId: edge.source,
      distanceM: edge.distanceM,
      speedKmh: edge.speedKmh,
      isOneway: edge.isOneway,
    });

    // If edge is bidirectional, also add reverse edge
    if (!edge.isOneway) {
      if (!this.adjacency.has(edge.target)) {
        this.adjacency.set(edge.target, []);
      }
      if (!this.reverseAdjacency.has(edge.source)) {
        this.reverseAdjacency.set(edge.source, []);
      }
      this.adjacency.get(edge.target)!.push({
        targetNodeId: edge.source,
        distanceM: edge.distanceM,
        speedKmh: edge.speedKmh,
        isOneway: false,
      });
      this.reverseAdjacency.get(edge.source)!.push({
        targetNodeId: edge.target,
        distanceM: edge.distanceM,
        speedKmh: edge.speedKmh,
        isOneway: false,
      });
    }
  }

  public getNeighbors(nodeId: string): GraphNeighbor[] {
    return this.adjacency.get(nodeId) || [];
  }

  public getReverseNeighbors(nodeId: string): GraphNeighbor[] {
    return this.reverseAdjacency.get(nodeId) || [];
  }

  public getNode(nodeId: string): LatLng | undefined {
    return this.nodes.get(nodeId);
  }

  public get nodeCount(): number {
    return this.nodes.size;
  }

  public get edgeCount(): number {
    let count = 0;
    for (const neighbors of this.adjacency.values()) {
      count += neighbors.length;
    }
    return count;
  }

  /**
   * Load entire graph or region from PostGIS into memory for high-performance routing.
   * If PostGIS is unavailable, loads realistic Colombo arterial network.
   */
  public async loadFromPostgres(): Promise<void> {
    try {
      const edgeCountRes = await pool.query('SELECT COUNT(*)::int AS count FROM road_edges;');
      if (Number(edgeCountRes.rows[0]?.count || 0) === 0) {
        throw new Error('road_edges table is empty in PostgreSQL');
      }

      console.log('[Graph] Attempting to load nodes from PostGIS...');
      const nodesRes = await pool.query(`
        SELECT id, ST_X(geom) as lng, ST_Y(geom) as lat FROM road_nodes;
      `);
      if (nodesRes.rows.length === 0) {
        throw new Error('road_nodes table is empty in PostgreSQL');
      }

      this.clearAll();
      for (const row of nodesRes.rows) {
        this.addNode({
          id: String(row.id),
          lat: parseFloat(row.lat),
          lng: parseFloat(row.lng),
        });
      }

      console.log(`[Graph] Loaded ${this.nodeCount} nodes. Loading edges...`);
      const edgesRes = await pool.query(`
        SELECT id, source, target, distance_m, speed_kmh, is_oneway FROM road_edges;
      `);
      for (const row of edgesRes.rows) {
        this.addEdge({
          id: String(row.id),
          source: String(row.source),
          target: String(row.target),
          distanceM: parseFloat(row.distance_m),
          speedKmh: parseFloat(row.speed_kmh),
          isOneway: Boolean(row.is_oneway),
        });
      }
      console.log(`[Graph] Graph ready: ${this.nodeCount} nodes, ${this.edgeCount} directed edges.`);
    } catch (err) {
      console.warn('[Graph] PostGIS load unavailable or empty. Loading Colombo arterial seed network into memory...', err);
      this.clearAll();
      seedColomboNetworkIntoGraph(this);
      console.log(`[Graph] In-memory graph ready: ${this.nodeCount} nodes, ${this.edgeCount} directed edges.`);
    }
  }

  /**
   * Fast O(1)-bucket synchronous spatial snap across large graphs (200k+ nodes).
   */
  public snapNearestSync(point: LatLng): SnappedPoint | null {
    if (this.nodes.size === 0) return null;

    const centerLatIdx = Math.floor(point.lat / RoadGraph.GRID_CELL_DEG);
    const centerLngIdx = Math.floor(point.lng / RoadGraph.GRID_CELL_DEG);

    let closestNodeId: string | null = null;
    let closestLocation: LatLng = { lat: 0, lng: 0 };
    let minDistanceM = Infinity;

    // Search expanding rings up to 5 cells (~5.5 km) before falling back to global scan
    for (let radius = 0; radius <= 5; radius++) {
      for (let dLat = -radius; dLat <= radius; dLat++) {
        for (let dLng = -radius; dLng <= radius; dLng++) {
          if (radius > 0 && Math.abs(dLat) !== radius && Math.abs(dLng) !== radius) {
            continue;
          }
          const bucket = this.spatialGrid.get(RoadGraph.gridKey(centerLatIdx + dLat, centerLngIdx + dLng));
          if (!bucket) continue;
          for (const nodeId of bucket) {
            const loc = this.nodes.get(nodeId);
            if (!loc) continue;
            const dist = haversineDistanceMeters(point, loc);
            if (dist < minDistanceM) {
              minDistanceM = dist;
              closestNodeId = nodeId;
              closestLocation = loc;
            }
          }
        }
      }
      // Once found and next ring minimum distance exceeds best match, stop early
      if (closestNodeId && minDistanceM <= radius * 950) {
        return {
          nodeId: closestNodeId,
          distanceM: Math.round(minDistanceM),
          location: closestLocation,
        };
      }
    }

    if (closestNodeId) {
      return {
        nodeId: closestNodeId,
        distanceM: Math.round(minDistanceM),
        location: closestLocation,
      };
    }

    // Fallback global scan for distant coordinates
    for (const [nodeId, location] of this.nodes.entries()) {
      const dist = haversineDistanceMeters(point, location);
      if (dist < minDistanceM) {
        minDistanceM = dist;
        closestNodeId = nodeId;
        closestLocation = location;
      }
    }

    return closestNodeId
      ? {
          nodeId: closestNodeId,
          distanceM: Math.round(minDistanceM),
          location: closestLocation,
        }
      : null;
  }

  /**
   * Snap arbitrary GPS coordinates to the nearest road node using spatial grid
   * with PostGIS KNN fallback.
   */
  public static async snapToNearestNode(point: LatLng, graphInstance?: RoadGraph): Promise<SnappedPoint | null> {
    const targetGraph = graphInstance || RoadGraph.activeInstance;

    // 1. In-Memory Spatial-Grid KNN Snap if targetGraph is populated
    if (targetGraph && targetGraph.nodes.size > 0) {
      const snapped = targetGraph.snapNearestSync(point);
      if (snapped) return snapped;
    }

    // 2. Try PostGIS KNN if targetGraph is not populated
    try {
      const res = await pool.query(
        `SELECT * FROM snap_to_nearest_road_node($1, $2);`,
        [point.lng, point.lat]
      );

      if (res.rows.length > 0) {
        const row = res.rows[0];
        const geomRes = await pool.query(
          `SELECT ST_X(geom) as lng, ST_Y(geom) as lat FROM road_nodes WHERE id = $1;`,
          [row.node_id]
        );
        if (geomRes.rows.length > 0) {
          const geomRow = geomRes.rows[0];
          const nodeId = String(row.node_id);
          return {
            nodeId,
            distanceM: parseFloat(row.distance_m),
            location: {
              lat: parseFloat(geomRow.lat),
              lng: parseFloat(geomRow.lng),
            },
          };
        }
      }
    } catch {
      // PostGIS query failed or DB disconnected
    }

    return null;
  }
}
