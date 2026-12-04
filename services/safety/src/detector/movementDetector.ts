/**
 * Stall & Trip-End Detector
 * Module 4: Safety Layer (Amaraweera MTP - 244015X)
 *
 * Pure state machine driven by GPS fix timestamps (recordedAt), never by wall-clock timers,
 * so the same trace always produces the same events.
 *
 *  - STALL:    the vehicle stays inside a small radius (stationary) for >= stallMinDurationSec
 *              anywhere except the trip origin or terminus. Emitted once per stationary episode.
 *  - TRIP_END: the vehicle has left the terminus area at some point, then dwells inside
 *              tripEndRadiusM of the corridor terminus for >= tripEndDwellSec. Emitted once.
 */

import { haversineDistanceMeters, LatLng } from './routeDistance';

export interface MovementConfig {
  stallSpeedMps: number;
  stallRadiusM: number;
  stallMinDurationSec: number;
  tripEndRadiusM: number;
  tripEndDwellSec: number;
}

export const DEFAULT_MOVEMENT_CONFIG: MovementConfig = {
  stallSpeedMps: 1.0,
  stallRadiusM: 40,
  stallMinDurationSec: 300,
  tripEndRadiusM: 150,
  tripEndDwellSec: 60,
};

export interface MovementFix extends LatLng {
  speedMps?: number;
  recordedAtMs: number;
}

export type MovementEvent =
  | { type: 'stall'; durationSec: number; lat: number; lng: number }
  | { type: 'stall_cleared'; durationSec: number }
  | { type: 'trip_end'; dwellSec: number; distanceToTerminusM: number };

export class MovementDetector {
  private readonly cfg: MovementConfig;
  private readonly origin: LatLng | null;
  private readonly terminus: LatLng | null;

  private anchor: MovementFix | null = null;
  private stallReported = false;
  private leftTerminusArea = false;
  private terminusArrivalMs: number | null = null;
  private tripEnded = false;
  private lastFixMs = -Infinity;

  constructor(corridorLngLat: [number, number][] | null, cfg?: Partial<MovementConfig>) {
    this.cfg = { ...DEFAULT_MOVEMENT_CONFIG, ...cfg };
    if (corridorLngLat && corridorLngLat.length >= 2) {
      const [oLng, oLat] = corridorLngLat[0];
      const [tLng, tLat] = corridorLngLat[corridorLngLat.length - 1];
      this.origin = { lat: oLat, lng: oLng };
      this.terminus = { lat: tLat, lng: tLng };
    } else {
      this.origin = null;
      this.terminus = null;
    }
  }

  get ended(): boolean {
    return this.tripEnded;
  }

  public process(fix: MovementFix): MovementEvent[] {
    const events: MovementEvent[] = [];
    if (this.tripEnded) return events;
    // Ignore out-of-order fixes (buffered uploads after reconnect)
    if (fix.recordedAtMs < this.lastFixMs) return events;
    this.lastFixMs = fix.recordedAtMs;

    // ---- Trip end ----
    if (this.terminus) {
      const dTerm = haversineDistanceMeters(fix, this.terminus);
      if (dTerm > this.cfg.tripEndRadiusM * 2) this.leftTerminusArea = true;

      if (this.leftTerminusArea && dTerm <= this.cfg.tripEndRadiusM) {
        if (this.terminusArrivalMs === null) this.terminusArrivalMs = fix.recordedAtMs;
        const dwellSec = (fix.recordedAtMs - this.terminusArrivalMs) / 1000;
        if (dwellSec >= this.cfg.tripEndDwellSec) {
          this.tripEnded = true;
          events.push({ type: 'trip_end', dwellSec, distanceToTerminusM: Math.round(dTerm) });
          return events;
        }
      } else {
        this.terminusArrivalMs = null;
      }
    }

    // ---- Stall ----
    const moving =
      this.anchor === null ||
      haversineDistanceMeters(fix, this.anchor) > this.cfg.stallRadiusM ||
      (fix.speedMps !== undefined && fix.speedMps >= this.cfg.stallSpeedMps);

    if (moving) {
      if (this.stallReported && this.anchor) {
        events.push({
          type: 'stall_cleared',
          durationSec: (fix.recordedAtMs - this.anchor.recordedAtMs) / 1000,
        });
      }
      this.anchor = fix;
      this.stallReported = false;
      return events;
    }

    const anchor = this.anchor!;
    const stationarySec = (fix.recordedAtMs - anchor.recordedAtMs) / 1000;
    if (!this.stallReported && stationarySec >= this.cfg.stallMinDurationSec && !this.isAtEndpoint(anchor)) {
      this.stallReported = true;
      events.push({ type: 'stall', durationSec: stationarySec, lat: anchor.lat, lng: anchor.lng });
    }
    return events;
  }

  private isAtEndpoint(p: LatLng): boolean {
    const r = this.cfg.tripEndRadiusM;
    if (this.origin && haversineDistanceMeters(p, this.origin) <= r) return true;
    if (this.terminus && haversineDistanceMeters(p, this.terminus) <= r) return true;
    return false;
  }
}
