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
import {
  startReliableGpsWatch,
  reverseGeocodeName,
  haversineMeters,
  RealGpsFix,
} from '../utils/geolocation';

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
  const [speedKmh, setSpeedKmh] = useState<number>(0);
  const [routePolyline, setRoutePolyline] = useState<MapCoordinate[]>([]);
  const [remainingDistKm, setRemainingDistKm] = useState<number | null>(null);
  const [remainingEtaMin, setRemainingEtaMin] = useState<number | null>(null);

  const [currentPos, setCurrentPos] = useState<{
    lat: number;
    lng: number;
    heading: number;
    accuracy: number;
    updatedAt: string;
  } | null>(null);
  const [currentStreetName, setCurrentStreetName] = useState<string>('');
  const [gpsStatus, setGpsStatus] = useState<'acquiring' | 'active' | 'denied' | 'error'>('acquiring');
  const [geoNotice, setGeoNotice] = useState<string>('Acquiring real device GPS position...');
  const [recenterCount, setRecenterCount] = useState<number>(0);
  const [restartWatchKey, setRestartWatchKey] = useState<number>(0);

  const [wsActive, setWsActive] = useState<boolean>(false);
  const [roomCount, setRoomCount] = useState<number>(1);
  const [completing, setCompleting] = useState<boolean>(false);

  const wsRef = useRef<WebSocket | null>(null);
  const wsJoinedRef = useRef<boolean>(false);
  const lastRoutedPosRef = useRef<MapCoordinate | null>(null);
  const lastGeocodedPosRef = useRef<MapCoordinate | null>(null);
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
  const stopsList = useMemo(
    () =>
      (carpoolTrip?.stops || shuttleTrip?.stops || []).filter(
        (s: any) => Number.isFinite(Number(s?.lat)) && Number.isFinite(Number(s?.lng))
      ),
    [carpoolTrip?.stops, shuttleTrip?.stops]
  );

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

  // 1. Load trip metadata & initial planned road-network corridor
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
          corridor.length >= 10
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

  // 2. Dynamically compute real OSM road route from Driver's ACTUAL live GPS position -> Destination
  useEffect(() => {
    if (!currentPos || stopsList.length === 0) return;

    // Only recompute road route when driver moves > 75m from previous routed origin
    if (
      lastRoutedPosRef.current &&
      haversineMeters(lastRoutedPosRef.current, currentPos) < 75
    ) {
      return;
    }
    lastRoutedPosRef.current = { lat: currentPos.lat, lng: currentPos.lng };

    const finalStop = stopsList[stopsList.length - 1];
    const destPt = { lat: Number(finalStop.lat), lng: Number(finalStop.lng) };
    const intermediatePickups = stopsList
      .slice(1, -1)
      .map((s: any) => ({ lat: Number(s.lat), lng: Number(s.lng) }))
      .filter((pt) => haversineMeters(currentPos, pt) > 60);

    let cancelled = false;
    routingApi
      .computeRoute({
        origin: { lat: currentPos.lat, lng: currentPos.lng },
        waypoints: intermediatePickups,
        destination: destPt,
        algorithm: 'astar',
        mode: 'time',
      })
      .then((res) => {
        if (cancelled) return;
        if (res.path && res.path.length >= 2) {
          setRoutePolyline(res.path);
        }
        if (typeof res.distanceM === 'number') {
          setRemainingDistKm(Number((res.distanceM / 1000).toFixed(1)));
        }
        if (typeof res.etaSeconds === 'number') {
          setRemainingEtaMin(Math.max(1, Math.round(res.etaSeconds / 60)));
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [currentPos?.lat, currentPos?.lng, stopsList]);

  // 3. Reverse-geocode Driver's actual GPS coordinates into real street/suburb name
  useEffect(() => {
    if (!currentPos) return;
    if (
      lastGeocodedPosRef.current &&
      haversineMeters(lastGeocodedPosRef.current, currentPos) < 50
    ) {
      return;
    }
    lastGeocodedPosRef.current = { lat: currentPos.lat, lng: currentPos.lng };
    let cancelled = false;
    reverseGeocodeName(currentPos.lat, currentPos.lng).then((name) => {
      if (!cancelled) setCurrentStreetName(name);
    });
    return () => {
      cancelled = true;
    };
  }, [currentPos?.lat, currentPos?.lng]);

  // 4. Connect to Safety WebSocket room & stream ONLY real GPS fixes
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

    // Keep live room participants updated with the driver's real stationary/moving GPS fix
    const heartbeat = setInterval(() => {
      if (latestRealGeoRef.current) {
        publishLatestRealLocation();
      }
    }, 4000);

    return () => {
      cancelled = true;
      clearInterval(heartbeat);
      wsJoinedRef.current = false;
      wsRef.current?.close();
      ws?.close();
    };
  }, [tripId, publishLatestRealLocation, broadcastStatusOverWs]);

  // 5. Watch ONLY Real Device Geolocation
  useEffect(() => {
    setGpsStatus('acquiring');
    setGeoNotice('Acquiring real device GPS position...');

    const stopWatch = startReliableGpsWatch(
      (fix: RealGpsFix) => {
        const timeStr = new Date(fix.timestampMs).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        setGpsStatus('active');
        setSpeedKmh(Math.round(fix.speedMps * 3.6));
        setCurrentPos({
          lat: fix.lat,
          lng: fix.lng,
          heading: fix.heading,
          accuracy: fix.accuracyM,
          updatedAt: timeStr,
        });
        setGeoNotice(
          `${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)} · ±${fix.accuracyM}m (${timeStr})`
        );
        latestRealGeoRef.current = {
          lat: fix.lat,
          lng: fix.lng,
          speed: fix.speedMps,
          heading: fix.heading,
          accuracy: fix.accuracyM,
        };
        publishLatestRealLocation();
      },
      (err) => {
        setGpsStatus(err.denied ? 'denied' : 'error');
        setGeoNotice(err.message);
      }
    );

    return () => {
      stopWatch();
    };
  }, [restartWatchKey, publishLatestRealLocation]);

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
      return stopsList.map((s: any, idx: number) => ({
        lat: Number(s.lat),
        lng: Number(s.lng),
        label: idx === 0 ? 'A' : idx === stopsList.length - 1 ? 'B' : String(idx),
        title: s.name || s.stopName || `Stop ${idx + 1}`,
        color:
          idx === 0
            ? '#15803d'
            : idx === stopsList.length - 1
              ? '#ba1a1a'
              : '#005db7',
      }));
    }
    return [];
  }, [stopsList]);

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
      {/* Top Real GPS Navigation Card */}
      <div className="absolute top-3 left-4 right-4 z-30 max-w-md mx-auto flex flex-col gap-2">
        <div className="bg-slate-900 text-white rounded-2xl p-3.5 flex items-center justify-between gap-3 border border-slate-700 shadow-lg">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[22px] text-white">my_location</span>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] uppercase font-bold text-emerald-400 truncate">
                  {currentPos ? 'Your Actual GPS Location' : routeTitle}
                </span>
                <span
                  className={`px-1.5 py-0.2 rounded text-[9px] font-bold uppercase shrink-0 ${
                    gpsStatus === 'active'
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                      : 'bg-amber-500/20 text-amber-300'
                  }`}
                >
                  {gpsStatus === 'active' ? 'Real GPS' : gpsStatus}
                </span>
              </div>
              <p className="text-xs font-bold leading-tight truncate mt-0.5">
                {currentStreetName
                  ? currentStreetName
                  : `${originLabel} → ${destLabel}`}
              </p>
              <p className="text-[10px] font-mono text-slate-300 truncate mt-0.5">{geoNotice}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onBack}
            className="w-8 h-8 rounded-full bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-white cursor-pointer shrink-0"
            title="Exit Navigation"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {(gpsStatus === 'denied' || gpsStatus === 'error') && (
          <div className="bg-amber-50 border border-amber-300 text-amber-950 rounded-2xl p-3 shadow-md flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span className="material-symbols-outlined text-amber-700 text-[20px] shrink-0">
                location_disabled
              </span>
              <span className="font-medium leading-snug">{geoNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setRestartWatchKey((k) => k + 1)}
              className="px-3 py-1.5 rounded-xl bg-amber-700 text-white font-bold text-xs shrink-0 cursor-pointer"
            >
              Enable GPS
            </button>
          </div>
        )}
      </div>

      {/* Floating Real Speed Indicator */}
      <div className="absolute left-4 top-28 z-20 flex flex-col items-start gap-2">
        <div className="bg-white rounded-xl px-3 py-1.5 flex flex-col items-center text-center border border-slate-200 shadow-sm">
          <span className="text-2xl font-bold text-slate-900 leading-none font-mono">{speedKmh}</span>
          <span className="text-[9px] uppercase font-bold text-slate-600 tracking-wider mt-0.5">
            KM/H
          </span>
        </div>
      </div>

      {/* Floating Right Map Controls: Recenter on Real GPS & QR Scanner */}
      <div className="absolute right-4 top-28 z-20 flex flex-col gap-2">
        <button
          type="button"
          onClick={() => {
            if (currentPos) {
              setRecenterCount((c) => c + 1);
            } else {
              setRestartWatchKey((k) => k + 1);
            }
          }}
          className="w-10 h-10 rounded-xl bg-white text-sky-700 border border-slate-200 flex items-center justify-center cursor-pointer shadow-sm"
          title="Center map on my real GPS location"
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

      {/* Main Map View — Renders real GPS dot + accuracy circle & real street route from current GPS */}
      <div className="w-full flex-1 relative">
        <SharedRouteMap
          routePolyline={routePolyline}
          markers={mapMarkers}
          liveLocation={
            currentPos
              ? {
                  lat: currentPos.lat,
                  lng: currentPos.lng,
                  heading: currentPos.heading,
                  accuracy: currentPos.accuracy,
                }
              : null
          }
          liveLabel={currentPos ? `My GPS (±${currentPos.accuracy}m)` : undefined}
          followLiveLocation={Boolean(currentPos)}
          recenterTrigger={recenterCount}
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
                  ? `Heading to Destination (${carpoolTrip?.passengers.length || 0} Matched)`
                  : 'Destination'}
              </span>
              <h3 className="text-base font-bold text-slate-900 mt-0.5 truncate">{destLabel}</h3>
            </div>
            <div className="bg-green-50 text-green-800 border border-green-200 px-2.5 py-1 rounded-xl text-xs font-bold shrink-0">
              {remainingEtaMin !== null ? `${remainingEtaMin} min` : tripStatus.replace('_', ' ')}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 py-2 border-y border-slate-100 text-center">
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Distance</span>
              <div className="text-sm font-bold text-slate-900">
                {remainingDistKm !== null ? `${remainingDistKm} km` : '--'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">GPS Accuracy</span>
              <div className="text-sm font-bold text-sky-700">
                {currentPos ? `±${currentPos.accuracy} m` : 'Pending'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Live Share</span>
              <div className="text-sm font-bold text-emerald-700">
                {wsActive && currentPos ? `Active (${roomCount})` : 'Standby'}
              </div>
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
