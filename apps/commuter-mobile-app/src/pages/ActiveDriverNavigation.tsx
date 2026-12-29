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
import { acquireCurrentGpsPosition } from '../utils/geolocation';

interface ActiveDriverNavigationProps {
  onBack: () => void;
  onScanPassClick?: () => void;
  tripId?: number;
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
  const [currentPos, setCurrentPos] = useState<{
    lat: number;
    lng: number;
    heading: number;
    accuracy: number;
  } | null>(null);
  const [gpsStatus, setGpsStatus] = useState<'acquiring' | 'active' | 'denied' | 'error'>('acquiring');
  const [geoNotice, setGeoNotice] = useState<string>('Acquiring real device GPS signal...');
  const [wsActive, setWsActive] = useState<boolean>(false);
  const [roomCount, setRoomCount] = useState<number>(1);
  const [completing, setCompleting] = useState<boolean>(false);

  const wsRef = useRef<WebSocket | null>(null);
  const wsJoinedRef = useRef<boolean>(false);
  const watchIdRef = useRef<number | null>(null);
  const latestRealGeoRef = useRef<{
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

  const publishLatestRealLocation = useCallback(() => {
    const geo = latestRealGeoRef.current;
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
        accuracy: Math.min(99, Math.max(1, geo.accuracy)),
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

  // 1. Load trip metadata & real PostGIS road-network route polyline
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

        let poly =
          corridor.length >= 10
            ? corridor
            : cp.plannedPath && cp.plannedPath.length >= 10
              ? cp.plannedPath
              : [];

        // If stored polyline had < 10 vertices, compute real OSM street path across carpool stops
        if (poly.length < 10 && cp.stops.length >= 2) {
          const computed = await routingApi
            .computeRoute({
              origin: { lat: cp.stops[0].lat, lng: cp.stops[0].lng },
              waypoints: cp.stops.slice(1, -1).map((s) => ({ lat: s.lat, lng: s.lng })),
              destination: {
                lat: cp.stops[cp.stops.length - 1].lat,
                lng: cp.stops[cp.stops.length - 1].lng,
              },
              algorithm: 'astar',
            })
            .catch(() => null);
          if (computed?.path && computed.path.length >= 2) {
            poly = computed.path;
          } else {
            poly = corridor.length >= 2 ? corridor : cp.plannedPath;
          }
        }

        if (!cancelled && poly.length >= 2) {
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

        if (corridor.length >= 10) {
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
          if (!cancelled) {
            setRoutePolyline(computed?.path?.length ? computed.path : corridor.length >= 2 ? corridor : validStops);
          }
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

  // 2. Connect to Safety WebSocket room & stream ONLY real GPS fixes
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
            publishLatestRealLocation();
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

    // Re-publish the latest real GPS reading every 3s ONLY when a real hardware/browser GPS fix exists
    const heartbeat = setInterval(() => {
      if (latestRealGeoRef.current) {
        publishLatestRealLocation();
      }
    }, 3000);

    return () => {
      cancelled = true;
      clearInterval(heartbeat);
      wsJoinedRef.current = false;
      wsRef.current?.close();
      ws?.close();
    };
  }, [tripId, publishLatestRealLocation, broadcastStatusOverWs]);

  // 3. Acquire & Watch ONLY Real Device Geolocation (`navigator.geolocation`)
  const startRealGpsStream = useCallback(() => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      setGpsStatus('error');
      setGeoNotice('Geolocation is unsupported on this device/browser.');
      return;
    }

    setGpsStatus('acquiring');
    setGeoNotice('Acquiring real GPS coordinates from device...');

    // Immediate initial fix
    acquireCurrentGpsPosition(12000)
      .then((fix) => {
        setGpsStatus('active');
        setGeoNotice(
          `Real GPS Live: ${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)} (±${fix.accuracyM}m)`
        );
        setSpeed(Math.round(fix.speedMps * 3.6));
        setCurrentPos({
          lat: fix.lat,
          lng: fix.lng,
          heading: fix.heading,
          accuracy: fix.accuracyM,
        });
        latestRealGeoRef.current = {
          lat: fix.lat,
          lng: fix.lng,
          speed: fix.speedMps,
          heading: fix.heading,
          accuracy: fix.accuracyM,
        };
        publishLatestRealLocation();
      })
      .catch((err: any) => {
        const msg = err?.message || 'Unable to read device GPS.';
        setGpsStatus(msg.toLowerCase().includes('denied') ? 'denied' : 'error');
        setGeoNotice(msg);
      });

    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
    }

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const spdMps = pos.coords.speed !== null && pos.coords.speed >= 0 ? pos.coords.speed : 0;
        const heading = pos.coords.heading !== null && Number.isFinite(pos.coords.heading) ? pos.coords.heading : 0;
        const accuracy = pos.coords.accuracy !== null && Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : 15;

        setGpsStatus('active');
        setSpeed(Math.round(spdMps * 3.6));
        setCurrentPos({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          heading,
          accuracy,
        });
        setGeoNotice(
          `Real GPS Live: ${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)} (±${accuracy}m)`
        );
        latestRealGeoRef.current = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          speed: spdMps,
          heading,
          accuracy,
        };
        publishLatestRealLocation();
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          setGpsStatus('denied');
          setGeoNotice('Location permission denied. Allow browser location access to share live GPS.');
        } else if (!latestRealGeoRef.current) {
          setGpsStatus('error');
          setGeoNotice(err.message || 'Waiting for device GPS fix...');
        }
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
    );
  }, [publishLatestRealLocation]);

  useEffect(() => {
    startRealGpsStream();
    return () => {
      if (watchIdRef.current !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, [startRealGpsStream]);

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
          title: `Stop ${idx + 1}: ${s.name || s.stopName || `Stop ${idx + 1}`}`,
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
          label: '1',
          title: `Origin: ${originLabel}`,
          color: '#15803d',
        },
        {
          lat: routePolyline[routePolyline.length - 1].lat,
          lng: routePolyline[routePolyline.length - 1].lng,
          label: '2',
          title: `Destination: ${destLabel}`,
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
            Select a published carpool ride or assigned shuttle trip to start live GPS navigation.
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
      <div className="absolute top-3 left-4 right-4 z-30 max-w-md mx-auto flex flex-col gap-2">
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
                  {gpsStatus === 'active' && wsActive ? 'Live GPS Active' : gpsStatus}
                </span>
              </div>
              <p className="text-xs font-semibold leading-tight truncate mt-0.5">
                {originLabel} → {destLabel}
              </p>
              <p className="text-[10px] text-green-100 truncate">{geoNotice}</p>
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

        {/* Honest Permission / Retry Prompt when Real GPS is not yet acquired */}
        {(gpsStatus === 'denied' || gpsStatus === 'error') && (
          <div className="bg-amber-50 border border-amber-300 text-amber-950 rounded-2xl p-3 shadow-md flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span className="material-symbols-outlined text-amber-700 text-[20px] shrink-0">
                location_searching
              </span>
              <span className="font-medium leading-snug">
                {gpsStatus === 'denied'
                  ? 'Allow Location permission in your browser address bar so passengers receive your real GPS.'
                  : 'Real GPS fix not received yet. Ensure OS Location Services are enabled.'}
              </span>
            </div>
            <button
              type="button"
              onClick={startRealGpsStream}
              className="px-3 py-1.5 rounded-xl bg-amber-700 text-white font-bold text-xs shrink-0 cursor-pointer"
            >
              Retry GPS
            </button>
          </div>
        )}
      </div>

      {/* Floating Real Speed Indicator */}
      <div className="absolute left-4 top-28 z-20 flex flex-col items-start gap-2">
        <div className="bg-white rounded-xl px-3 py-1.5 flex flex-col items-center text-center border border-slate-200 shadow-sm">
          <span className="text-2xl font-bold text-slate-900 leading-none">{speed}</span>
          <span className="text-[9px] uppercase font-bold text-slate-600 tracking-wider mt-0.5">
            KM/H
          </span>
        </div>
      </div>

      {/* Floating Right Controls */}
      <div className="absolute right-4 top-28 z-20 flex flex-col gap-2">
        <button
          type="button"
          onClick={startRealGpsStream}
          className="w-10 h-10 rounded-xl bg-white text-green-700 border border-slate-200 flex items-center justify-center cursor-pointer shadow-sm"
          title="Refresh Real Device GPS"
        >
          <span className="material-symbols-outlined text-[20px]">my_location</span>
        </button>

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

      {/* Main Map View — Only renders live marker when real device GPS fix exists */}
      <div className="w-full flex-1 relative">
        <SharedRouteMap
          routePolyline={routePolyline}
          markers={mapMarkers}
          liveLocation={
            currentPos
              ? { lat: currentPos.lat, lng: currentPos.lng, heading: currentPos.heading }
              : null
          }
          liveLabel={currentPos ? `GPS (±${currentPos.accuracy}m)` : undefined}
          followLiveLocation={Boolean(currentPos)}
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
              <h3 className="text-base font-bold text-slate-900 mt-0.5 truncate">{destLabel}</h3>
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
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Device GPS</span>
              <div className="text-sm font-bold text-green-700">
                {currentPos ? `±${currentPos.accuracy}m` : 'Waiting'}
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
