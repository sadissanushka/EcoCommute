import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  bookingApi,
  routingApi,
  safetyApi,
  CarpoolTripDetails,
  RideMatchItem,
} from '../api/client';
import { ShuttleTrip, MyBooking, User } from '../types';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import {
  startReliableGpsWatch,
  reverseGeocodeName,
  haversineMeters,
} from '../utils/geolocation';
import { resolveActiveCommutePlan } from '../utils/commutePreferences';

interface LiveTrackingProps {
  user?: User | null;
  tripId?: number;
  tripKind?: 'shuttle' | 'carpool';
  onOpenSos: (safetyTripId?: number) => void;
  onBack: () => void;
  onNavigateToBooking?: () => void;
  onNavigateToPreferences?: () => void;
}

export const LiveTracking: React.FC<LiveTrackingProps> = ({
  user,
  tripId: propTripId,
  tripKind,
  onOpenSos,
  onNavigateToBooking,
  onNavigateToPreferences,
}) => {
  const commutePlan = useMemo(
    () => resolveActiveCommutePlan(user?.preferences),
    [user?.preferences]
  );
  const proximityAlertsEnabled = commutePlan.proximityAlerts;
  const proximityRadiusM = commutePlan.proximityRadiusM;
  const tripUpdatesEnabled = user?.preferences?.notifications?.tripUpdates ?? true;
  const [activeTripId, setActiveTripId] = useState<number | null>(propTripId ?? null);
  const [safetyTripId, setSafetyTripId] = useState<number>();
  const [myBookings, setMyBookings] = useState<MyBooking[]>([]);
  const [myCarpoolMatches, setMyCarpoolMatches] = useState<RideMatchItem[]>([]);
  const [tripDetails, setTripDetails] = useState<ShuttleTrip | null>(null);
  const [carpoolDetails, setCarpoolDetails] = useState<CarpoolTripDetails | null>(null);
  const [availableTrips, setAvailableTrips] = useState<ShuttleTrip[]>([]);
  const [rideStatus, setRideStatus] = useState<string>('scheduled');
  const [followRider, setFollowRider] = useState<boolean>(true);
  const [recenterCount, setRecenterCount] = useState<number>(0);
  const [mapExpanded, setMapExpanded] = useState<boolean>(false);

  // Passenger's own real device GPS location ("You" marker)
  const [geoPermission, setGeoPermission] = useState<'acquiring' | 'granted' | 'denied'>('acquiring');
  const [userLocation, setUserLocation] = useState<
    (MapCoordinate & { accuracy?: number }) | null
  >(null);
  const [retryUserGpsKey, setRetryUserGpsKey] = useState<number>(0);

  // Rider / Driver real GPS location received over Safety WebSocket
  const [vehicleLocation, setVehicleLocation] = useState<
    (MapCoordinate & { heading?: number; accuracy?: number; updatedAt?: string }) | null
  >(null);
  const [riderStreetName, setRiderStreetName] = useState<string>('');
  const [etaFromRiderMin, setEtaFromRiderMin] = useState<number | null>(null);
  const [distFromRiderKm, setDistFromRiderKm] = useState<number | null>(null);
  const [smoothCorridor, setSmoothCorridor] = useState<MapCoordinate[]>([]);

  // Telematics & WebSocket state
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [participantsCount, setParticipantsCount] = useState<number>(0);
  const [telemetry, setTelemetry] = useState<{
    speedKmh: number;
    distanceMeters: number;
    isDeviated: boolean;
    anomalyMessage: string | null;
  }>({
    speedKmh: 0,
    distanceMeters: 0,
    isDeviated: false,
    anomalyMessage: null,
  });

  const [showDriverModal, setShowDriverModal] = useState<boolean>(false);
  const [sosStatus, setSosStatus] = useState<'idle' | 'sending' | 'active' | 'error'>('idle');
  const [sosErrorMsg, setSosErrorMsg] = useState<string | null>(null);
  const [proximityDismissed, setProximityDismissed] = useState<boolean>(false);
  const [tripUpdateToast, setTripUpdateToast] = useState<string | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>(() =>
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );

  const wsRef = useRef<WebSocket | null>(null);
  const keepaliveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastGeocodedRiderRef = useRef<MapCoordinate | null>(null);
  const lastRoutedRiderRef = useRef<MapCoordinate | null>(null);
  const notifiedProximityTripRef = useRef<number | null>(null);

  // Watch passenger's own real GPS for the "You" marker
  useEffect(() => {
    const stop = startReliableGpsWatch(
      (fix) => {
        setGeoPermission('granted');
        setUserLocation({
          lat: fix.lat,
          lng: fix.lng,
          accuracy: fix.accuracyM,
        });
      },
      (err) => {
        if (err.denied) {
          setGeoPermission('denied');
        }
      }
    );
    return () => stop();
  }, [retryUserGpsKey]);

  const loadSingleTripContext = useCallback(async (targetId: number, kind?: 'shuttle' | 'carpool') => {
    setSafetyTripId(undefined);
    const [cp, sh] = await Promise.all([
      kind === 'shuttle' ? Promise.resolve(null) : routingApi.getCarpoolTrip(targetId).catch(() => null),
      bookingApi.getTripDetails(targetId).catch(() => null),
    ]);

    const resolved = cp ? targetId : await safetyApi.shuttleTrip(targetId);
    const [corridor, latestSnap] = await Promise.all([
      safetyApi.getCorridor(resolved, 'core'), safetyApi.getLatestTelemetry(resolved),
    ]);
    setSafetyTripId(resolved);
    if (cp) {
      setCarpoolDetails(cp);
      setTripDetails(null);
      setRideStatus(latestSnap?.status || cp.status || 'scheduled');
      const poly =
        corridor.length >= 2
          ? corridor
          : cp.plannedPath && cp.plannedPath.length >= 2
            ? cp.plannedPath
            : cp.stops.map((s) => ({ lat: s.lat, lng: s.lng }));
      setSmoothCorridor(poly);
    } else if (sh) {
      setTripDetails(sh);
      setCarpoolDetails(null);
      setRideStatus(latestSnap?.status || sh.status || 'scheduled');
      if (corridor.length >= 2) {
        setSmoothCorridor(corridor);
      } else if (Array.isArray(sh.stops) && sh.stops.length >= 2) {
        const validStops = sh.stops
          .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
          .map((s: any) => ({ lat: Number(s.lat), lng: Number(s.lng) }));
        setSmoothCorridor(validStops);
      } else {
        setSmoothCorridor([]);
      }
    } else {
      setSmoothCorridor(corridor);
      if (latestSnap?.status) setRideStatus(latestSnap.status);
    }

    if (
      latestSnap?.lastLocation &&
      Number.isFinite(Number(latestSnap.lastLocation.lat)) &&
      Number.isFinite(Number(latestSnap.lastLocation.lng))
    ) {
      setVehicleLocation({
        lat: Number(latestSnap.lastLocation.lat),
        lng: Number(latestSnap.lastLocation.lng),
        heading: Number(latestSnap.lastLocation.heading || 0),
        accuracy: Number(latestSnap.lastLocation.accuracy || 15),
        updatedAt: latestSnap.lastLocation.recordedAt,
      });
      setTelemetry((prev) => ({
        ...prev,
        speedKmh: Math.round(Number(latestSnap.lastLocation!.speed || 0) * 3.6),
      }));
    }
  }, []);

  useEffect(() => {
    let isMounted = true;

    async function loadData() {
      const [bookings, ridesData, trips] = await Promise.all([
        bookingApi.getMyBookings().catch(() => [] as MyBooking[]),
        routingApi.getRides().catch(() => ({ offers: [], requests: [], myOffers: [], myMatches: [] })),
        bookingApi.getTrips().catch(() => [] as ShuttleTrip[]),
      ]);

      if (!isMounted) return;

      setMyBookings(bookings);
      setMyCarpoolMatches(ridesData.myMatches || []);
      setAvailableTrips(trips);

      let targetTripId = propTripId;
      let targetKind = tripKind;

      if (!targetTripId && ridesData.myMatches?.length > 0) {
        const liveMatch = ridesData.myMatches.find((m) => m.tripStatus === 'in_progress' && m.tripId);
        const anyMatch = ridesData.myMatches.find((m) => m.tripId);
        targetTripId = liveMatch?.tripId || anyMatch?.tripId;
        targetKind = 'carpool';
      }

      if (!targetTripId && bookings.length > 0) {
        const activeBooking = bookings.find(
          (b) => b.status === 'confirmed' || b.status === 'boarded'
        );
        targetTripId = (activeBooking || bookings[0]).tripId;
        targetKind = 'shuttle';
      }

      if (!targetTripId && ridesData.myOffers?.length > 0) {
        const liveOffer = ridesData.myOffers.find((o) => o.tripStatus === 'in_progress' && o.tripId);
        if (liveOffer?.tripId) { targetTripId = liveOffer.tripId; targetKind = 'carpool'; }
      }

      if (!targetTripId && trips.length > 0) {
        targetTripId = trips[0].id;
        targetKind = 'shuttle';
      }

      const resolvedTripId = targetTripId ?? null;
      setActiveTripId(resolvedTripId);

      if (resolvedTripId) {
        await loadSingleTripContext(resolvedTripId, targetKind);
      }
    }

    loadData().catch(() => setSosErrorMsg('Trip authorization or tracking unavailable.'));
    return () => {
      isMounted = false;
    };
  }, [propTripId, tripKind, loadSingleTripContext]);

  const activeStops = useMemo(
    () =>
      (carpoolDetails?.stops || tripDetails?.stops || []).filter(
        (s: any) => Number.isFinite(Number(s?.lat)) && Number.isFinite(Number(s?.lng))
      ),
    [carpoolDetails?.stops, tripDetails?.stops]
  );

  useEffect(() => {
    if (!vehicleLocation) {
      setRiderStreetName('');
      return;
    }
    if (
      !lastGeocodedRiderRef.current ||
      haversineMeters(lastGeocodedRiderRef.current, vehicleLocation) >= 50
    ) {
      lastGeocodedRiderRef.current = { lat: vehicleLocation.lat, lng: vehicleLocation.lng };
      reverseGeocodeName(vehicleLocation.lat, vehicleLocation.lng).then((name) => {
        setRiderStreetName(name);
      });
    }

    if (
      activeStops.length >= 1 &&
      (!lastRoutedRiderRef.current ||
        haversineMeters(lastRoutedRiderRef.current, vehicleLocation) >= 75)
    ) {
      lastRoutedRiderRef.current = { lat: vehicleLocation.lat, lng: vehicleLocation.lng };
      const finalStop = activeStops[activeStops.length - 1];
      routingApi
        .computeRoute({
          origin: { lat: vehicleLocation.lat, lng: vehicleLocation.lng },
          destination: { lat: Number(finalStop.lat), lng: Number(finalStop.lng) },
          algorithm: 'astar',
          mode: 'time',
        })
        .then((res) => {
          if (res.path?.length >= 2) {
            setSmoothCorridor(res.path);
          }
          if (typeof res.distanceM === 'number') {
            setDistFromRiderKm(Number((res.distanceM / 1000).toFixed(1)));
          }
          if (typeof res.etaSeconds === 'number') {
            setEtaFromRiderMin(Math.max(1, Math.round(res.etaSeconds / 60)));
          }
        })
        .catch(() => {});
    }
  }, [vehicleLocation?.lat, vehicleLocation?.lng, activeStops]);

  const handleSelectTrip = async (newTripId: number, kind?: 'shuttle' | 'carpool') => {
    if (!newTripId || (newTripId === activeTripId && (kind === 'carpool') === Boolean(carpoolDetails))) return;
    setVehicleLocation(null);
    setRiderStreetName('');
    setDistFromRiderKm(null);
    setEtaFromRiderMin(null);
    lastGeocodedRiderRef.current = null;
    lastRoutedRiderRef.current = null;
    setTelemetry({ speedKmh: 0, distanceMeters: 0, isDeviated: false, anomalyMessage: null });
    setActiveTripId(newTripId);
    await loadSingleTripContext(newTripId, kind);
  };

  // Connect to Safety WebSocket room
  useEffect(() => {
    if (!safetyTripId) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let ws: WebSocket | null = null;

    async function connectSocket() {
      const wsUrl = await safetyApi.socketUrl();
      if (cancelled) return;
      ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!ws) return;
        setWsConnected(true);
        ws.send(JSON.stringify({ v: 1, type: 'join', tripId: safetyTripId }));

        keepaliveTimerRef.current = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);

          if (msg.type === 'joined') {
            const participantList = Array.isArray(msg.participants) ? msg.participants : [];
            setParticipantsCount(participantList.length || 1);
            if (msg.tripStatus) {
              setRideStatus(msg.tripStatus);
            }
            if (Array.isArray(msg.corridor) && msg.corridor.length >= 2) {
              setSmoothCorridor(msg.corridor);
            }
            const driverWithLoc =
              participantList.find((p: any) => p?.role === 'driver' && p?.lastLocation) ||
              participantList.find((p: any) => p?.role === 'admin' && p?.lastLocation) ||
              participantList.find((p: any) => p?.lastLocation);
            if (
              driverWithLoc?.lastLocation &&
              Number.isFinite(Number(driverWithLoc.lastLocation.lat)) &&
              Number.isFinite(Number(driverWithLoc.lastLocation.lng))
            ) {
              setVehicleLocation({
                lat: Number(driverWithLoc.lastLocation.lat),
                lng: Number(driverWithLoc.lastLocation.lng),
                heading: Number(driverWithLoc.lastLocation.heading || 0),
                accuracy: Number(driverWithLoc.lastLocation.accuracy || 15),
                updatedAt: driverWithLoc.lastLocation.recordedAt,
              });
              setTelemetry((prev) => ({
                ...prev,
                speedKmh: Math.round(Number(driverWithLoc.lastLocation.speed || 0) * 3.6),
              }));
            }
          }

          if (msg.type === 'trip_status' && msg.status) {
            setRideStatus(msg.status);
            if (tripUpdatesEnabled) {
              const label =
                msg.status === 'in_progress'
                  ? 'Your driver started the ride — live GPS tracking active!'
                  : msg.status === 'completed'
                    ? 'Trip marked completed.'
                    : `Trip status updated: ${String(msg.status).replace('_', ' ')}`;
              setTripUpdateToast(label);
              setTimeout(() => setTripUpdateToast(null), 6000);
            }
          }

          if (msg.type === 'location') {
            const rawSpeedMps = Number(msg.speed ?? 0);
            const speedKmh = Math.round(rawSpeedMps * 3.6);
            const distM = Math.round(Number(msg.distanceM ?? msg.distanceMeters ?? 0));

            setVehicleLocation({
              lat: Number(msg.lat),
              lng: Number(msg.lng),
              heading: Number(msg.heading || 0),
              accuracy: Number(msg.accuracy || 15),
              updatedAt: msg.recordedAt || new Date().toISOString(),
            });
            setRideStatus((prev) => (prev === 'completed' ? prev : 'in_progress'));
            setTelemetry((prev) => ({
              ...prev,
              speedKmh,
              distanceMeters: distM,
              isDeviated: distM > 250,
            }));
          }

          if (msg.type === 'deviation' || msg.type === 'anomaly') {
            setTelemetry((prev) => ({
              ...prev,
              distanceMeters: Math.round(Number(msg.distanceM ?? prev.distanceMeters)),
              isDeviated: msg.level !== 'normal',
              anomalyMessage: msg.level === 'normal' ? null : msg.message || 'Corridor deviation detected by safety shield',
            }));
          }

          if (msg.type === 'sos') {
            setSosStatus('active');
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => setWsConnected(false);
      ws.onerror = () => setWsConnected(false);
    }

    connectSocket().catch(() => setWsConnected(false));

    return () => {
      cancelled = true;
      if (keepaliveTimerRef.current) clearInterval(keepaliveTimerRef.current);
      if (wsRef.current) wsRef.current.close();
      if (ws) ws.close();
    };
  }, [safetyTripId, tripUpdatesEnabled]);

  const handleTriggerSos = async () => {
    setSosStatus('sending');
    setSosErrorMsg(null);
    try {
      const lat = userLocation?.lat ?? vehicleLocation?.lat;
      const lng = userLocation?.lng ?? vehicleLocation?.lng;
      await safetyApi.triggerSos({
        ...(activeTripId ? { tripId: safetyTripId } : {}),
        ...(lat !== undefined && lng !== undefined ? { lat, lng } : {}),
        note: 'Live commute emergency assistance request from mobile web client',
      });
      setSosStatus('active');
    } catch (err: any) {
      setSosStatus('error');
      setSosErrorMsg(err?.message || 'Failed to dispatch SOS alert.');
    }
  };

  const isCarpool = Boolean(carpoolDetails);

  const routePolyline: MapCoordinate[] = useMemo(() => {
    if (smoothCorridor.length >= 2) return smoothCorridor;
    if (activeStops.length >= 2) {
      return activeStops.map((s: any) => ({
        lat: Number(s.lat),
        lng: Number(s.lng),
      }));
    }
    return [];
  }, [smoothCorridor, activeStops]);

  const mapMarkers: SharedMapMarker[] = useMemo(() => {
    const baseMarkers: SharedMapMarker[] =
      activeStops.length > 0
        ? activeStops.map((s: any, idx: number) => ({
            lat: Number(s.lat),
            lng: Number(s.lng),
            label: idx === 0 ? 'A' : idx === activeStops.length - 1 ? 'B' : String(idx),
            title: s.name || s.stopName || `Stop ${idx + 1}`,
            color:
              idx === 0
                ? '#0d631b'
                : idx === activeStops.length - 1
                  ? '#ba1a1a'
                  : '#005db7',
          }))
        : [];

    if (userLocation) {
      baseMarkers.push({
        lat: userLocation.lat,
        lng: userLocation.lng,
        label: 'You',
        title: `Your GPS (${userLocation.lat.toFixed(4)}, ${userLocation.lng.toFixed(4)})`,
        color: '#4f46e5',
      });
    }

    return baseMarkers;
  }, [activeStops, userLocation]);

  const activeBooking = activeTripId ? myBookings.find((b) => b.tripId === activeTripId) : undefined;
  const activeCarpoolMatch = activeTripId
    ? myCarpoolMatches.find((m) => m.tripId === activeTripId)
    : undefined;

  const displayRouteTitle =
    carpoolDetails?.routeName ||
    tripDetails?.routeName ||
    activeBooking?.routeName ||
    (activeCarpoolMatch
      ? `Carpool · ${activeCarpoolMatch.originName} → ${activeCarpoolMatch.destinationName}`
      : 'Live Location Tracking');

  const driverDisplayName =
    carpoolDetails?.driverName ||
    tripDetails?.driverName ||
    activeCarpoolMatch?.driverName ||
    'Assigned Driver';

  const vehicleDisplay =
    carpoolDetails?.vehicle.plateNo ||
    tripDetails?.vehicle.plateNo ||
    activeBooking?.plateNo ||
    activeCarpoolMatch?.driverVehicle ||
    'Corporate Vehicle';

  const uniqueCarpoolOptions = useMemo(() => {
    const seen = new Set<number>();
    return myCarpoolMatches.filter((m) => {
      if (!m.tripId || seen.has(m.tripId)) return false;
      seen.add(m.tripId);
      return true;
    });
  }, [myCarpoolMatches]);

  const totalTripChoices =
    uniqueCarpoolOptions.length + myBookings.length + availableTrips.length;

  // Resolve passenger's real pickup coordinate for Proximity Alerts (live GPS -> pickup stop -> saved Home/Office GPS)
  const pickupReference = useMemo((): { coord: MapCoordinate; label: string } | null => {
    if (userLocation) {
      return {
        coord: { lat: userLocation.lat, lng: userLocation.lng },
        label: 'your live GPS',
      };
    }
    if (commutePlan.originCoord) {
      return {
        coord: commutePlan.originCoord,
        label: commutePlan.originName || 'your saved pickup',
      };
    }
    if (activeStops.length > 0) {
      return {
        coord: { lat: Number(activeStops[0].lat), lng: Number(activeStops[0].lng) },
        label: String(activeStops[0].name || activeStops[0].stopName || 'pickup stop'),
      };
    }
    return null;
  }, [userLocation, commutePlan.originCoord, commutePlan.originName, activeStops]);

  const pickupDistanceM = useMemo((): number | null => {
    if (!vehicleLocation || !pickupReference) return null;
    return Math.round(haversineMeters(vehicleLocation, pickupReference.coord));
  }, [vehicleLocation, pickupReference]);

  const isWithinProximity = Boolean(
    proximityAlertsEnabled &&
      rideStatus === 'in_progress' &&
      pickupDistanceM !== null &&
      pickupDistanceM <= proximityRadiusM
  );

  // Fire haptic + browser notification once per trip when driver enters user's configured proximity radius
  useEffect(() => {
    if (!isWithinProximity || !activeTripId || !pickupReference || pickupDistanceM === null) {
      return;
    }
    if (notifiedProximityTripRef.current === activeTripId) return;
    notifiedProximityTripRef.current = activeTripId;
    setProximityDismissed(false);

    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate([180, 90, 180]);
      } catch {
        // Ignore if user gesture required
      }
    }

    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification('Ride Approaching Pickup', {
          body: `${driverDisplayName} is ${pickupDistanceM}m from ${pickupReference.label}.`,
        });
      } catch {
        // Ignore WebView notification unsupported error
      }
    }
  }, [
    isWithinProximity,
    activeTripId,
    pickupReference,
    pickupDistanceM,
    driverDisplayName,
  ]);

  const handleEnableBrowserNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    try {
      const res = await Notification.requestPermission();
      setNotifPerm(res);
    } catch {
      // Ignore permission prompt errors
    }
  };

  const etaLabel =
    etaFromRiderMin !== null
      ? `ETA ${etaFromRiderMin} min`
      : carpoolDetails?.timeWindowStart ||
        (tripDetails?.departAt
          ? new Date(tripDetails.departAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })
          : 'Scheduled');

  return (
    <div className="w-full max-w-lg mx-auto h-[calc(100dvh-128px)] min-h-[480px] px-3 py-2 flex flex-col gap-2 font-sans bg-surface overflow-hidden">
      {/* 1. Docked Top Status & Trip Selector Bar (Never overlapped by map) */}
      <div className="shrink-0 flex flex-col gap-1.5">
        <div className="bg-surface-container-lowest p-2.5 rounded-2xl shadow-sm border border-outline-variant/30 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-3 h-3 rounded-full shrink-0 ${
                vehicleLocation
                  ? 'bg-sky-600'
                  : wsConnected
                    ? 'bg-primary'
                    : 'bg-surface-variant border border-outline'
              }`}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-bold text-on-surface truncate max-w-[190px]">
                  {riderStreetName || displayRouteTitle}
                </span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase ${
                    rideStatus === 'in_progress'
                      ? 'bg-emerald-700 text-white'
                      : rideStatus === 'completed'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-surface-container-high text-on-surface-variant'
                  }`}
                >
                  {rideStatus === 'in_progress' ? 'Rider Live' : rideStatus.replace('_', ' ')}
                </span>
              </div>
              {sosErrorMsg && (
                <div className="text-[10px] text-red-600 font-semibold">{sosErrorMsg}</div>
              )}
              <div className="text-[10px] text-on-surface-variant truncate">
                {vehicleLocation ? (
                  <span className="font-mono">
                    {driverDisplayName.split(' ')[0]}: {vehicleLocation.lat.toFixed(5)},{' '}
                    {vehicleLocation.lng.toFixed(5)} (±{Math.round(vehicleLocation.accuracy || 15)}m)
                  </span>
                ) : (
                  <span>
                    {wsConnected
                      ? 'Connected · Waiting for rider device GPS'
                      : 'Connecting to live GPS stream...'}
                  </span>
                )}
              </div>
            </div>
          </div>

          {totalTripChoices > 1 && (
            <select
              value={activeTripId ? `${carpoolDetails ? 'carpool' : 'shuttle'}:${activeTripId}` : ''}
              onChange={(e) => { const [kind, id] = e.target.value.split(':'); void handleSelectTrip(Number(id), kind as 'shuttle' | 'carpool'); }}
              className="text-xs font-semibold bg-surface-container-high text-on-surface border border-outline-variant/40 rounded-xl px-2 py-1.5 outline-none cursor-pointer max-w-[130px] truncate shrink-0"
            >
              {uniqueCarpoolOptions.length > 0 && (
                <optgroup label="My Carpool Rides">
                  {uniqueCarpoolOptions.map((m) => (
                    <option key={`cp-${m.tripId}`} value={`carpool:${m.tripId}`}>
                      Carpool #{m.tripId} · {m.originName} → {m.destinationName}
                    </option>
                  ))}
                </optgroup>
              )}
              {myBookings.length > 0 && (
                <optgroup label="My Booked Shuttles">
                  {myBookings.map((b) => (
                    <option key={`mb-${b.id}`} value={`shuttle:${b.tripId}`}>
                      Trip #{b.tripId} - {b.routeName}
                    </option>
                  ))}
                </optgroup>
              )}
              {availableTrips.length > 0 && (
                <optgroup label="Corridor Shuttles">
                  {availableTrips.map((t) => (
                    <option key={`tr-${t.id}`} value={`shuttle:${t.id}`}>
                      Trip #{t.id} - {t.routeName}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          )}
        </div>

        {geoPermission === 'denied' && (
          <div className="bg-amber-50 px-3 py-2 rounded-xl border border-amber-300 flex items-center justify-between gap-2 text-xs text-amber-950">
            <span>Allow browser Location access to also display your own GPS marker.</span>
            <button
              type="button"
              onClick={() => setRetryUserGpsKey((k) => k + 1)}
              className="px-2.5 py-1 rounded-lg bg-amber-700 text-white font-bold text-[11px] cursor-pointer shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {telemetry.isDeviated && (
          <div className="px-3 py-2 rounded-xl bg-error-container text-on-error-container text-xs flex items-center justify-between border border-error/30">
            <div className="flex items-center gap-2 min-w-0">
              <span className="material-symbols-outlined text-[18px] text-error shrink-0">warning</span>
              <span className="font-bold truncate">
                {telemetry.anomalyMessage || `Off corridor by ${telemetry.distanceMeters}m`}
              </span>
            </div>
            <button
              onClick={() => onOpenSos(safetyTripId)}
              className="bg-error text-on-error px-2.5 py-1 rounded-lg font-bold text-[11px] uppercase cursor-pointer shrink-0"
            >
              SOS
            </button>
          </div>
        )}

        {sosStatus === 'active' && (
          <div className="px-3 py-2 rounded-xl bg-error text-on-error text-xs flex items-center justify-between">
            <span className="font-bold">Safety Dispatch Alerted · Emergency Team Responding</span>
            <span className="text-[10px] bg-white/20 px-2 py-0.5 rounded font-bold">ACTIVE</span>
          </div>
        )}

        {tripUpdateToast && (
          <div className="px-3 py-2 rounded-xl bg-primary text-on-primary text-xs font-semibold flex items-center justify-between gap-2 shadow-sm">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="material-symbols-outlined text-[16px] shrink-0">info</span>
              <span className="truncate">{tripUpdateToast}</span>
            </div>
            <button
              type="button"
              onClick={() => setTripUpdateToast(null)}
              className="text-on-primary/80 hover:text-on-primary cursor-pointer"
            >
              <span className="material-symbols-outlined text-[15px]">close</span>
            </button>
          </div>
        )}

        {isWithinProximity && !proximityDismissed && pickupDistanceM !== null && pickupReference && (
          <div className="px-3 py-2 rounded-xl bg-emerald-700 text-white text-xs flex items-center justify-between gap-2 shadow-sm">
            <div className="flex items-center gap-2 min-w-0">
              <span className="material-symbols-outlined text-[18px] shrink-0">
                notifications_active
              </span>
              <div className="min-w-0">
                <span className="font-bold block truncate">
                  Proximity Alert: {driverDisplayName.split(' ')[0]} is {pickupDistanceM}m away!
                </span>
                <span className="text-[10px] text-emerald-100 block truncate">
                  Within your {proximityRadiusM}m alert zone ({pickupReference.label})
                </span>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {notifPerm === 'default' && (
                <button
                  type="button"
                  onClick={handleEnableBrowserNotifications}
                  className="px-2 py-1 rounded-lg bg-white/20 hover:bg-white/30 text-[10px] font-bold cursor-pointer"
                >
                  Push On
                </button>
              )}
              <button
                type="button"
                onClick={() => setProximityDismissed(true)}
                aria-label="Dismiss proximity alert"
                className="p-0.5 rounded hover:bg-white/20 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 2. Isolated Interactive Map Frame (Expands cleanly without hiding docked details) */}
      <div className="flex-1 min-h-[210px] relative rounded-2xl overflow-hidden">
        <SharedRouteMap
          routePolyline={routePolyline}
          markers={mapMarkers}
          liveLocation={vehicleLocation}
          liveLabel={
            vehicleLocation
              ? `${driverDisplayName.split(' ')[0]} (±${Math.round(vehicleLocation.accuracy || 15)}m)`
              : undefined
          }
          followLiveLocation={followRider}
          recenterTrigger={recenterCount}
          heightClass="h-full"
          roundedClass="rounded-2xl"
        />

        {/* Map Corner Controls (z-10 sits safely above isolated z-0 map) */}
        <div className="absolute top-2.5 right-2.5 z-10 flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => setMapExpanded((v) => !v)}
            className="px-2.5 py-1.5 rounded-xl bg-white/95 text-slate-900 border border-slate-200 shadow-md text-[11px] font-bold cursor-pointer flex items-center gap-1"
            title={mapExpanded ? 'Show full ride details card' : 'Expand map view'}
          >
            <span className="material-symbols-outlined text-[16px] text-primary">
              {mapExpanded ? 'expand_less' : 'open_in_full'}
            </span>
            <span>{mapExpanded ? 'Show Details' : 'Larger Map'}</span>
          </button>

          {vehicleLocation && (
            <button
              type="button"
              onClick={() => {
                setFollowRider(true);
                setRecenterCount((c) => c + 1);
              }}
              className="px-2.5 py-1.5 rounded-xl bg-white/95 text-slate-900 border border-slate-200 shadow-md text-[11px] font-bold cursor-pointer flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-[15px] text-sky-700">my_location</span>
              <span>Center Rider</span>
            </button>
          )}
        </div>
      </div>

      {/* 3. Docked Bottom Telematics Details (Full Card OR Compact Always-Visible Bar when map is expanded) */}
      {mapExpanded ? (
        <div className="shrink-0 bg-surface-container-lowest px-3 py-2.5 rounded-2xl shadow-sm border border-outline-variant/30 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-bold text-on-surface truncate">
              {driverDisplayName} · {vehicleDisplay}
            </div>
            <div className="text-[11px] text-on-surface-variant font-mono">
              {telemetry.speedKmh} km/h · {distFromRiderKm !== null ? `${distFromRiderKm} km · ` : ''}
              {etaLabel}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setMapExpanded(false)}
              className="px-2.5 py-1.5 rounded-xl bg-surface-container-high text-on-surface text-xs font-bold cursor-pointer"
            >
              Details
            </button>
            <button
              type="button"
              onClick={handleTriggerSos}
              disabled={sosStatus === 'sending'}
              className="px-2.5 py-1.5 rounded-xl bg-error text-on-error text-xs font-bold cursor-pointer"
            >
              SOS
            </button>
          </div>
        </div>
      ) : (
        <div className="shrink-0 bg-surface-container-lowest p-3.5 rounded-2xl shadow-sm border border-outline-variant/30 flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[10px] text-primary font-bold uppercase tracking-wider">
                  {isCarpool ? 'Colleague Carpool Host' : tripDetails?.vehicle.type || 'Corporate Shuttle'}
                </span>
                {(activeBooking || activeCarpoolMatch) && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded-md bg-primary/10 text-primary font-bold">
                    {activeCarpoolMatch
                      ? 'Matched Passenger'
                      : `Booked (${activeBooking!.partySize} Seat${activeBooking!.partySize > 1 ? 's' : ''})`}
                  </span>
                )}
              </div>
              <h3 className="text-sm font-bold text-on-surface mt-0.5 truncate">
                {driverDisplayName} · {vehicleDisplay}
              </h3>
            </div>

            <div className="flex items-center gap-1 bg-surface-container-high px-2.5 py-1 rounded-xl text-xs font-semibold text-on-surface shrink-0">
              <span className="material-symbols-outlined text-[15px] text-primary">schedule</span>
              <span>{etaLabel}</span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 py-2 border-y border-outline-variant/20 text-center">
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Rider Speed</span>
              <div className="text-sm font-bold text-on-surface font-mono">
                {telemetry.speedKmh} km/h
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Remaining</span>
              <div className="text-sm font-bold text-on-surface">
                {distFromRiderKm !== null
                  ? `${distFromRiderKm} km`
                  : telemetry.distanceMeters > 0
                    ? `${telemetry.distanceMeters} m`
                    : '--'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">GPS Status</span>
              <div className="text-sm font-bold text-primary">
                {vehicleLocation
                  ? `±${Math.round(vehicleLocation.accuracy || 15)}m`
                  : `${participantsCount} in room`}
              </div>
            </div>
          </div>

          <div className="flex gap-2">
            <button
              onClick={handleTriggerSos}
              disabled={sosStatus === 'sending'}
              className="flex-1 py-2 rounded-xl bg-error-container text-on-error-container font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm hover:brightness-95 cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[17px]">emergency</span>
              <span>{sosStatus === 'sending' ? 'Dispatching...' : 'Emergency SOS'}</span>
            </button>

            <button
              onClick={() => setShowDriverModal(true)}
              className="px-3.5 py-2 rounded-xl bg-surface-container-high text-on-surface font-semibold text-xs flex items-center justify-center gap-1.5 hover:bg-surface-container-highest transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">badge</span>
              <span>{isCarpool ? 'Ride Info' : 'Driver Info'}</span>
            </button>

            {!activeBooking && !activeCarpoolMatch && onNavigateToBooking && (
              <button
                onClick={onNavigateToBooking}
                className="px-3 py-2 rounded-xl bg-primary/10 text-primary font-bold text-xs flex items-center justify-center gap-1 hover:bg-primary/20 transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">add_circle</span>
                <span>Book</span>
              </button>
            )}
          </div>
        </div>
      )}

      {showDriverModal && (
        <div className="fixed inset-0 z-[100] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-outline-variant/30 flex flex-col gap-4">
            <div className="flex items-center justify-between border-b border-outline-variant/20 pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-[22px]">badge</span>
                <h4 className="font-bold text-base text-on-surface">
                  {isCarpool ? 'Carpool Host & Live GPS' : 'Driver & Shuttle Details'}
                </h4>
              </div>
              <button
                onClick={() => setShowDriverModal(false)}
                className="p-1 rounded-full text-on-surface-variant hover:bg-surface-container-high transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <div className="flex flex-col gap-3 text-xs">
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">
                  {isCarpool ? 'Ride Host' : 'Assigned Driver'}
                </span>
                <span className="font-bold text-on-surface">{driverDisplayName}</span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Vehicle</span>
                <span className="font-bold text-on-surface">{vehicleDisplay}</span>
              </div>
              {riderStreetName && (
                <div className="flex justify-between items-center py-1 gap-3">
                  <span className="text-on-surface-variant shrink-0">Current Street</span>
                  <span className="font-bold text-on-surface truncate">{riderStreetName}</span>
                </div>
              )}
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Ride Status</span>
                <span className="font-bold text-primary uppercase">
                  {rideStatus.replace('_', ' ')}
                </span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Proximity Alerts</span>
                <div className="flex items-center gap-2">
                  <span className="font-bold text-on-surface">
                    {proximityAlertsEnabled
                      ? `On (≤ ${proximityRadiusM}m${pickupDistanceM !== null ? ` · now ${pickupDistanceM}m` : ''})`
                      : 'Muted'}
                  </span>
                  {onNavigateToPreferences && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowDriverModal(false);
                        onNavigateToPreferences();
                      }}
                      className="text-secondary font-bold underline cursor-pointer"
                    >
                      Configure
                    </button>
                  )}
                </div>
              </div>
            </div>

            <button
              onClick={() => setShowDriverModal(false)}
              className="w-full py-2.5 rounded-xl bg-surface-container-high text-on-surface font-semibold text-xs hover:bg-surface-container-highest transition-colors cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
