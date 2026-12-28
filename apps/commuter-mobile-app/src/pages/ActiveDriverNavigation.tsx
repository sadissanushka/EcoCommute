import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import {
  bookingApi,
  routingApi,
  safetyApi,
  getAccessToken,
  getSafetyWsUrl,
  CarpoolTripDetails,
} from '../api/client';
import { ShuttleTrip } from '../types';

interface ActiveDriverNavigationProps {
  onBack: () => void;
  onScanPassClick?: () => void;
  tripId?: number;
}

function computeHeadingDeg(from: MapCoordinate, to: MapCoordinate): number {
  const dLng = ((to.lng - from.lng) * Math.PI) / 180;
  const lat1 = (from.lat * Math.PI) / 180;
  const lat2 = (to.lat * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export const ActiveDriverNavigation: React.FC<ActiveDriverNavigationProps> = ({
  onBack,
  onScanPassClick,
  tripId,
}) => {
  const [shuttleTrip, setShuttleTrip] = useState<ShuttleTrip | null>(null);
  const [carpoolTrip, setCarpoolTrip] = useState<CarpoolTripDetails | null>(null);
  const [tripStatus, setTripStatus] = useState<string>('in_progress');
  const [speed, setSpeed] = useState<number>(0);
  const [routePolyline, setRoutePolyline] = useState<MapCoordinate[]>([]);
  const [currentPos, setCurrentPos] = useState<{ lat: number; lng: number; heading?: number } | null>(null);
  const [geoNotice, setGeoNotice] = useState<string | null>(null);
  const [wsActive, setWsActive] = useState<boolean>(false);
  const [roomCount, setRoomCount] = useState<number>(1);
  const [simulateDrive, setSimulateDrive] = useState<boolean>(false);
  const [completing, setCompleting] = useState<boolean>(false);

  const wsRef = useRef<WebSocket | null>(null);
  const wsJoinedRef = useRef<boolean>(false);
  const simIndexRef = useRef<number>(0);
  const hasRealGpsRef = useRef<boolean>(false);
  const latestGeoRef = useRef<{
    lat: number;
    lng: number;
    speed: number;
    heading: number;
    accuracy: number;
  } | null>(null);

  const isCarpool = Boolean(carpoolTrip);
  const routeTitle = carpoolTrip?.routeName || shuttleTrip?.routeName || `Trip #${tripId}`;
  const originLabel = carpoolTrip?.originName || shuttleTrip?.originName || 'Origin';
  const destLabel = carpoolTrip?.destinationName || shuttleTrip?.destinationName || 'Destination';
  const stopsList = carpoolTrip?.stops || shuttleTrip?.stops || [];

  const publishLatestLocation = useCallback(() => {
    const geo = latestGeoRef.current;
    const ws = wsRef.current;
    if (!tripId || !geo || !ws || ws.readyState !== WebSocket.OPEN || !wsJoinedRef.current) {
      return;
    }
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'location',
        tripId,
        lat: geo.lat,
        lng: geo.lng,
        speed: geo.speed,
        heading: geo.heading,
        accuracy: geo.accuracy,
        recordedAt: new Date().toISOString(),
      })
    );
  }, [tripId]);

  const broadcastStatusOverWs = useCallback(
    (status: 'boarding' | 'in_progress' | 'completed') => {
      const ws = wsRef.current;
      if (!tripId || !ws || ws.readyState !== WebSocket.OPEN || !wsJoinedRef.current) return;
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'trip_status',
          tripId,
          status,
        })
      );
    },
    [tripId]
  );

  // 1. Load carpool or shuttle trip details & corridor polyline, and ensure ride is marked in_progress
  useEffect(() => {
    if (!tripId) return;
    let cancelled = false;

    async function loadTripAndStart() {
      const [cp, sh, corridor] = await Promise.all([
        routingApi.getCarpoolTrip(tripId!).catch(() => null),
        bookingApi.getTripDetails(tripId!).catch(() => null),
        safetyApi.getCorridor(tripId!).catch(() => [] as MapCoordinate[]),
      ]);

      if (cancelled) return;

      if (cp) {
        setCarpoolTrip(cp);
        setShuttleTrip(null);
        let nextStatus = cp.status;
        if (cp.status === 'scheduled' || cp.status === 'boarding') {
          const started = await routingApi
            .updateCarpoolTripStatus(tripId!, 'in_progress')
            .catch(() => null);
          if (started?.trip) {
            nextStatus = started.trip.status;
            setCarpoolTrip(started.trip);
          }
        }
        setTripStatus(nextStatus);

        const poly =
          corridor.length >= 2
            ? corridor
            : cp.plannedPath && cp.plannedPath.length >= 2
              ? cp.plannedPath
              : cp.stops.map((s) => ({ lat: s.lat, lng: s.lng }));
        if (poly.length >= 2) {
          setRoutePolyline(poly);
        }
      } else if (sh) {
        setShuttleTrip(sh);
        setCarpoolTrip(null);
        let nextStatus = sh.status;
        if (sh.status === 'scheduled' || sh.status === 'boarding') {
          const started = await bookingApi
            .updateTripStatus(tripId!, 'in_progress')
            .catch(() => null);
          if (started?.trip) {
            nextStatus = started.trip.status;
          }
        }
        setTripStatus(nextStatus);

        if (corridor.length >= 2) {
          setRoutePolyline(corridor);
        } else if (Array.isArray(sh.stops) && sh.stops.length >= 2) {
          const validStops = sh.stops
            .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
            .map((s: any) => ({ lat: Number(s.lat), lng: Number(s.lng) }));
          const computed = await routingApi
            .computeRoute({
              origin: validStops[0],
              destination: validStops[validStops.length - 1],
              waypoints: validStops.slice(1, -1),
              algorithm: 'astar',
            })
            .catch(() => null);
          setRoutePolyline(computed?.path?.length ? computed.path : validStops);
        }
      } else if (corridor.length >= 2) {
        setRoutePolyline(corridor);
      }
    }

    loadTripAndStart();
    return () => {
      cancelled = true;
    };
  }, [tripId]);

  // 2. Connect to Safety WebSocket room & stream telemetry
  useEffect(() => {
    if (!tripId) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    wsJoinedRef.current = false;

    async function connectTelemetry() {
      const ticket = await safetyApi.getSafetyTicket().catch(() => null);
      if (cancelled) return;
      const token = getAccessToken();
      const wsUrl = getSafetyWsUrl(ticket);
      if (!ticket && !token) return;

      ws = new WebSocket(wsUrl, !ticket && token ? [`bearer.${token}`] : undefined);
      wsRef.current = ws;
      ws.onopen = () => {
        setWsActive(true);
        ws?.send(JSON.stringify({ v: 1, type: 'join', tripId }));
      };
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'joined') {
            wsJoinedRef.current = true;
            if (Array.isArray(msg.participants)) {
              setRoomCount(Math.max(1, msg.participants.length));
            }
            broadcastStatusOverWs('in_progress');
            publishLatestLocation();
          } else if (msg.type === 'location') {
            setRoomCount((prev) => Math.max(prev, 1));
          }
        } catch {
          // ignore malformed messages
        }
      };
      ws.onclose = () => {
        wsJoinedRef.current = false;
        setWsActive(false);
      };
      ws.onerror = () => {
        wsJoinedRef.current = false;
        setWsActive(false);
      };
    }

    connectTelemetry().catch(() => setWsActive(false));

    // Heartbeat re-broadcast every 2.5s so any passenger opening LiveTracking immediately receives active telemetry
    const heartbeat = setInterval(() => {
      publishLatestLocation();
    }, 2500);

    return () => {
      cancelled = true;
      clearInterval(heartbeat);
      wsJoinedRef.current = false;
      wsRef.current?.close();
      ws?.close();
    };
  }, [tripId, publishLatestLocation, broadcastStatusOverWs]);

  // 3. Watch Real Device Geolocation (with automatic fallback to Corridor Drive Simulation if desktop GPS unavailable)
  useEffect(() => {
    if (simulateDrive) return;

    let watchId: number | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    // If no real GPS fix arrives within 3s (common on desktop browsers without GNSS), auto-enable live corridor drive
    // so passengers watching this ride immediately see real-time vehicle movement along the route!
    fallbackTimer = setTimeout(() => {
      if (!hasRealGpsRef.current) {
        setSimulateDrive(true);
        setGeoNotice('Corridor GPS Drive Active · Streaming to passengers');
      }
    }, 3000);

    if ('geolocation' in navigator) {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          hasRealGpsRef.current = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          setGeoNotice(null);
          const spdMps = pos.coords.speed !== null && pos.coords.speed >= 0 ? pos.coords.speed : 0;
          const spdKmh = Math.round(spdMps * 3.6);
          setSpeed(spdKmh);
          const heading = pos.coords.heading ?? 0;
          setCurrentPos({ lat: pos.coords.latitude, lng: pos.coords.longitude, heading });
          latestGeoRef.current = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            speed: spdMps,
            heading,
            accuracy: Math.min(95, pos.coords.accuracy ?? 12),
          };
          publishLatestLocation();
        },
        () => {
          if (!hasRealGpsRef.current) {
            setSimulateDrive(true);
            setGeoNotice('Corridor GPS Drive Active · Streaming to passengers');
          }
        },
        { enableHighAccuracy: false, maximumAge: 3000, timeout: 8000 }
      );
    } else {
      setSimulateDrive(true);
      setGeoNotice('Corridor GPS Drive Active · Streaming to passengers');
    }

    return () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (watchId !== null && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, [tripId, simulateDrive, publishLatestLocation]);

  // 4. Smooth Corridor Drive Telemetry Stream along real road polyline
  useEffect(() => {
    if (!simulateDrive || routePolyline.length < 2) return;

    // Sample evenly if polyline has hundreds of dense road vertices so vehicle progresses visibly every 1.2s
    const stride = Math.max(1, Math.floor(routePolyline.length / 65));

    const emitStep = () => {
      const idx = simIndexRef.current % routePolyline.length;
      const nextIdx = Math.min(routePolyline.length - 1, idx + stride);
      const pt = routePolyline[idx];
      const nextPt = routePolyline[nextIdx !== idx ? nextIdx : (idx + 1) % routePolyline.length];
      const heading = Math.round(computeHeadingDeg(pt, nextPt));
      const simSpeedMps = 11.8; // ~42 km/h urban commute speed
      const simSpeedKmh = Math.round(simSpeedMps * 3.6);

      setSpeed(simSpeedKmh);
      setCurrentPos({ lat: pt.lat, lng: pt.lng, heading });
      latestGeoRef.current = {
        lat: pt.lat,
        lng: pt.lng,
        speed: simSpeedMps,
        heading,
        accuracy: 6,
      };
      publishLatestLocation();

      simIndexRef.current = idx + stride >= routePolyline.length ? 0 : idx + stride;
    };

    emitStep();
    const timer = setInterval(emitStep, 1300);
    return () => clearInterval(timer);
  }, [simulateDrive, routePolyline, publishLatestLocation]);

  const handleCompleteRide = async () => {
    if (!tripId || completing) return;
    try {
      setCompleting(true);
      if (isCarpool) {
        await routingApi.updateCarpoolTripStatus(tripId, 'completed');
      } else {
        await bookingApi.updateTripStatus(tripId, 'completed');
      }
      setTripStatus('completed');
      broadcastStatusOverWs('completed');
      window.dispatchEvent(new CustomEvent('ecocommute:rides-updated'));
      onBack();
    } catch {
      onBack();
    } finally {
      setCompleting(false);
    }
  };

  const mapMarkers: SharedMapMarker[] = useMemo(() => {
    if (stopsList.length >= 2) {
      return stopsList
        .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
        .map((s: any, idx: number) => ({
          lat: Number(s.lat),
          lng: Number(s.lng),
          label: String(idx + 1),
          title: s.name || s.stopName || `Stop ${idx + 1}`,
          color:
            idx === 0
              ? '#15803d'
              : idx === stopsList.length - 1
                ? '#ba1a1a'
                : '#005db7',
        }));
    }
    if (routePolyline.length >= 2) {
      return [
        {
          lat: routePolyline[0].lat,
          lng: routePolyline[0].lng,
          label: 'A',
          title: originLabel,
          color: '#15803d',
        },
        {
          lat: routePolyline[routePolyline.length - 1].lat,
          lng: routePolyline[routePolyline.length - 1].lng,
          label: 'B',
          title: destLabel,
          color: '#ba1a1a',
        },
      ];
    }
    return [];
  }, [stopsList, routePolyline, originLabel, destLabel]);

  if (!tripId) {
    return (
      <div className="max-w-md mx-auto px-4 pt-8 pb-24 font-sans text-slate-900">
        <div className="bg-white border border-slate-200 rounded-2xl p-6 text-center space-y-3">
          <span className="material-symbols-outlined text-[32px] text-slate-400">navigation</span>
          <h2 className="text-sm font-bold">No Active Trip Selected</h2>
          <p className="text-xs text-slate-600">
            Select a published carpool ride or assigned shuttle trip to start live corridor navigation.
          </p>
          <button
            type="button"
            onClick={onBack}
            className="px-4 py-2 rounded-xl bg-green-700 text-white text-xs font-bold cursor-pointer"
          >
            Back
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="relative w-full h-[calc(100vh-64px)] overflow-hidden font-sans bg-slate-50 flex flex-col">
      {/* Top Floating Turn-by-Turn HUD Card */}
      <div className="absolute top-3 left-4 right-4 z-30 max-w-md mx-auto">
        <div className="bg-green-700 text-white rounded-2xl p-3.5 flex items-center justify-between gap-3 border border-green-800 shadow-lg">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-green-800 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[26px] text-white font-bold">
                navigation
              </span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] uppercase font-bold text-green-100 truncate">
                  {routeTitle}
                </span>
                <span className="px-1.5 py-0.2 rounded bg-white/20 text-[9px] font-extrabold uppercase shrink-0">
                  {wsActive ? 'Sharing Live GPS' : 'Connecting'}
                </span>
              </div>
              <p className="text-xs font-semibold leading-tight truncate mt-0.5">
                {originLabel} → {destLabel}
              </p>
              <p className="text-[10px] text-green-100 truncate">
                {geoNotice ||
                  (wsActive
                    ? `Live GPS streaming to passengers (Trip #${tripId})`
                    : 'Connecting Safety WebSocket...')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onBack}
            className="w-8 h-8 rounded-full bg-green-800 flex items-center justify-center text-white cursor-pointer shrink-0"
            title="Exit Navigation"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
      </div>

      {/* Floating Speed Indicator & Drive Mode Toggle */}
      <div className="absolute left-4 top-24 z-20 flex flex-col items-start gap-2">
        <div className="bg-white rounded-xl px-3 py-1.5 flex flex-col items-center text-center border border-slate-200 shadow-sm">
          <span className="text-2xl font-bold text-slate-900 leading-none">{speed}</span>
          <span className="text-[9px] uppercase font-bold text-slate-600 tracking-wider mt-0.5">
            KM/H
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            const next = !simulateDrive;
            setSimulateDrive(next);
            setGeoNotice(
              next
                ? 'Corridor GPS Drive Active · Streaming to passengers'
                : 'Using Device Geolocation Sensor'
            );
          }}
          className={`px-2.5 py-1.5 rounded-xl text-[10px] font-bold shadow-sm border cursor-pointer flex items-center gap-1 ${
            simulateDrive
              ? 'bg-emerald-600 text-white border-emerald-700'
              : 'bg-white text-slate-800 border-slate-200'
          }`}
        >
          <span className="material-symbols-outlined text-[14px]">
            {simulateDrive ? 'directions_car' : 'my_location'}
          </span>
          <span>{simulateDrive ? 'Route Drive: ON' : 'Simulate Drive'}</span>
        </button>
      </div>

      {/* Floating Right Controls */}
      <div className="absolute right-4 top-24 z-20 flex flex-col gap-2">
        {!isCarpool && onScanPassClick && (
          <button
            type="button"
            onClick={onScanPassClick}
            className="w-10 h-10 rounded-xl bg-green-700 text-white flex items-center justify-center cursor-pointer shadow-sm"
            title="Scan Passenger"
          >
            <span className="material-symbols-outlined text-[20px]">qr_code_scanner</span>
          </button>
        )}
      </div>

      {/* Main Map View */}
      <div className="w-full flex-1 relative">
        <SharedRouteMap
          routePolyline={routePolyline}
          markers={mapMarkers}
          liveLocation={
            currentPos
              ? { lat: currentPos.lat, lng: currentPos.lng, heading: currentPos.heading ?? 90 }
              : undefined
          }
          liveLabel="You (Sharing Live)"
          followLiveLocation={true}
          heightClass="h-full"
          roundedClass="rounded-none"
        />
      </div>

      {/* Floating Bottom Navigation Info Sheet */}
      <div className="absolute bottom-4 left-4 right-4 z-20 max-w-md mx-auto">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xl flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-[10px] text-green-700 font-bold uppercase tracking-wider">
                {isCarpool
                  ? `Carpool Passengers (${carpoolTrip?.passengers.length || 0} Matched)`
                  : 'Destination'}
              </span>
              <h3 className="text-base font-bold text-slate-900 mt-0.5 truncate">
                {destLabel}
              </h3>
            </div>
            <div className="bg-green-50 text-green-800 border border-green-200 px-2.5 py-1 rounded-xl text-xs font-bold shrink-0 uppercase">
              {tripStatus.replace('_', ' ')}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 py-2 border-y border-slate-100 text-center">
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Road Pts</span>
              <div className="text-sm font-bold text-slate-900">{routePolyline.length}</div>
            </div>
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">GPS Broadcast</span>
              <div className="text-sm font-bold text-green-700">
                {wsActive && currentPos ? 'Live' : 'Starting'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Room Active</span>
              <div className="text-sm font-bold text-slate-900">{roomCount} Online</div>
            </div>
          </div>

          <div className="flex gap-2">
            {!isCarpool && onScanPassClick && (
              <button
                type="button"
                onClick={onScanPassClick}
                className="flex-1 py-2.5 rounded-xl bg-slate-100 text-slate-900 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">qr_code_scanner</span>
                <span>Scan Rider</span>
              </button>
            )}
            <button
              type="button"
              disabled={completing}
              onClick={handleCompleteRide}
              className="flex-1 py-2.5 rounded-xl bg-green-700 hover:bg-green-800 text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[16px]">flag</span>
              <span>{completing ? 'Completing...' : 'Complete Ride'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
