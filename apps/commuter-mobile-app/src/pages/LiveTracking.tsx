import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  bookingApi,
  routingApi,
  safetyApi,
  getAccessToken,
  getSafetyWsUrl,
  CarpoolTripDetails,
  RideMatchItem,
} from '../api/client';
import { ShuttleTrip, MyBooking } from '../types';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';

interface LiveTrackingProps {
  tripId?: number;
  onOpenSos: () => void;
  onBack: () => void;
  onNavigateToBooking?: () => void;
}

export const LiveTracking: React.FC<LiveTrackingProps> = ({
  tripId: propTripId,
  onOpenSos,
  onNavigateToBooking,
}) => {
  const [activeTripId, setActiveTripId] = useState<number | null>(propTripId ?? null);
  const [myBookings, setMyBookings] = useState<MyBooking[]>([]);
  const [myCarpoolMatches, setMyCarpoolMatches] = useState<RideMatchItem[]>([]);
  const [tripDetails, setTripDetails] = useState<ShuttleTrip | null>(null);
  const [carpoolDetails, setCarpoolDetails] = useState<CarpoolTripDetails | null>(null);
  const [availableTrips, setAvailableTrips] = useState<ShuttleTrip[]>([]);
  const [rideStatus, setRideStatus] = useState<string>('scheduled');
  const [followRider, setFollowRider] = useState<boolean>(true);

  // Passenger local geolocation state (strictly for showing passenger's own "You" marker)
  const [geoPermission, setGeoPermission] = useState<
    'prompt' | 'granted' | 'denied' | 'unsupported'
  >('prompt');
  const [userLocation, setUserLocation] = useState<
    (MapCoordinate & { accuracy?: number }) | null
  >(null);

  // Rider / Driver live vehicle location received over Safety WebSocket
  const [vehicleLocation, setVehicleLocation] = useState<
    (MapCoordinate & { heading?: number; updatedAt?: string }) | null
  >(null);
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

  const wsRef = useRef<WebSocket | null>(null);
  const geoWatchIdRef = useRef<number | null>(null);
  const keepaliveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const startWatchingPosition = useCallback(() => {
    if (!('geolocation' in navigator)) return;
    if (geoWatchIdRef.current !== null) return;

    geoWatchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        const { latitude, longitude, accuracy } = position.coords;
        setUserLocation({
          lat: latitude,
          lng: longitude,
          accuracy: Math.round(accuracy),
        });
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setGeoPermission('denied');
        }
      },
      {
        enableHighAccuracy: false,
        maximumAge: 5000,
        timeout: 12000,
      }
    );
  }, []);

  const stopWatchingPosition = () => {
    if (geoWatchIdRef.current !== null) {
      navigator.geolocation.clearWatch(geoWatchIdRef.current);
      geoWatchIdRef.current = null;
    }
  };

  useEffect(() => {
    if (!('geolocation' in navigator)) {
      setGeoPermission('unsupported');
      return;
    }
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions
        .query({ name: 'geolocation' as PermissionName })
        .then((permissionStatus) => {
          if (permissionStatus.state === 'granted') {
            setGeoPermission('granted');
            startWatchingPosition();
          } else if (permissionStatus.state === 'denied') {
            setGeoPermission('denied');
          } else {
            setGeoPermission('prompt');
          }
        })
        .catch(() => setGeoPermission('prompt'));
    }
    return () => stopWatchingPosition();
  }, [startWatchingPosition]);

  const requestLocationPermission = () => {
    if (!('geolocation' in navigator)) {
      setGeoPermission('unsupported');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setGeoPermission('granted');
        setUserLocation({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: Math.round(position.coords.accuracy),
        });
        startWatchingPosition();
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setGeoPermission('denied');
        }
      },
      { enableHighAccuracy: false, timeout: 10000 }
    );
  };

  // Load details & corridor for a specific tripId (Carpool OR Shuttle)
  const loadSingleTripContext = useCallback(async (targetId: number) => {
    const [cp, sh, corridor, latestSnap] = await Promise.all([
      routingApi.getCarpoolTrip(targetId).catch(() => null),
      bookingApi.getTripDetails(targetId).catch(() => null),
      safetyApi.getCorridor(targetId).catch(() => [] as MapCoordinate[]),
      safetyApi.getLatestTelemetry(targetId).catch(() => null),
    ]);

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
        const computed = await routingApi
          .computeRoute({
            origin: validStops[0],
            destination: validStops[validStops.length - 1],
            waypoints: validStops.slice(1, -1),
            algorithm: 'astar',
          })
          .catch(() => null);
        setSmoothCorridor(computed?.path?.length ? computed.path : validStops);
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
        updatedAt: latestSnap.lastLocation.recordedAt,
      });
      setTelemetry((prev) => ({
        ...prev,
        speedKmh: Math.round(Number(latestSnap.lastLocation!.speed || 0) * 3.6),
      }));
    }
  }, []);

  // Load User Bookings, Matched Carpool Rides, and Shuttle Trips on mount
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

      // Priority: explicit propTripId > live in_progress carpool match > confirmed carpool match > active shuttle booking > live published offer > first shuttle
      let targetTripId = propTripId;

      if (!targetTripId && ridesData.myMatches?.length > 0) {
        const liveMatch = ridesData.myMatches.find((m) => m.tripStatus === 'in_progress' && m.tripId);
        const anyMatch = ridesData.myMatches.find((m) => m.tripId);
        targetTripId = liveMatch?.tripId || anyMatch?.tripId;
      }

      if (!targetTripId && bookings.length > 0) {
        const activeBooking = bookings.find(
          (b) => b.status === 'confirmed' || b.status === 'boarded'
        );
        targetTripId = (activeBooking || bookings[0]).tripId;
      }

      if (!targetTripId && ridesData.myOffers?.length > 0) {
        const liveOffer = ridesData.myOffers.find((o) => o.tripStatus === 'in_progress' && o.tripId);
        if (liveOffer?.tripId) targetTripId = liveOffer.tripId;
      }

      if (!targetTripId && trips.length > 0) {
        targetTripId = trips[0].id;
      }

      const resolvedTripId = targetTripId ?? null;
      setActiveTripId(resolvedTripId);

      if (resolvedTripId) {
        await loadSingleTripContext(resolvedTripId);
      }
    }

    loadData();
    return () => {
      isMounted = false;
    };
  }, [propTripId, loadSingleTripContext]);

  // Periodic status refresh so if rider starts the ride while passenger has LiveTracking open, status & latest GPS sync automatically
  useEffect(() => {
    if (!activeTripId) return;
    const poll = setInterval(async () => {
      const snap = await safetyApi.getLatestTelemetry(activeTripId);
      if (snap?.status) {
        setRideStatus(snap.status);
      }
      if (
        snap?.lastLocation &&
        Number.isFinite(Number(snap.lastLocation.lat)) &&
        Number.isFinite(Number(snap.lastLocation.lng))
      ) {
        setVehicleLocation((prev) =>
          prev
            ? prev
            : {
                lat: Number(snap.lastLocation!.lat),
                lng: Number(snap.lastLocation!.lng),
                heading: Number(snap.lastLocation!.heading || 0),
                updatedAt: snap.lastLocation!.recordedAt,
              }
        );
      }
    }, 5000);
    return () => clearInterval(poll);
  }, [activeTripId]);

  const handleSelectTrip = async (newTripId: number) => {
    if (!newTripId || newTripId === activeTripId) return;
    setVehicleLocation(null);
    setTelemetry({ speedKmh: 0, distanceMeters: 0, isDeviated: false, anomalyMessage: null });
    setActiveTripId(newTripId);
    await loadSingleTripContext(newTripId);
  };

  // Connect to Module 4 Safety WebSocket server with short-lived WS ticket
  useEffect(() => {
    if (!activeTripId) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let ws: WebSocket | null = null;

    async function connectSocket() {
      const ticket = await safetyApi.getSafetyTicket().catch(() => null);
      if (cancelled) return;

      const token = getAccessToken();
      const wsUrl = getSafetyWsUrl(ticket);
      if (!ticket && !token) {
        return;
      }

      ws = new WebSocket(wsUrl, !ticket && token ? [`bearer.${token}`] : undefined);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!ws) return;
        setWsConnected(true);
        ws.send(
          JSON.stringify({
            v: 1,
            type: 'join',
            tripId: activeTripId,
          })
        );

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
                updatedAt: driverWithLoc.lastLocation.recordedAt,
              });
              setTelemetry((prev) => ({
                ...prev,
                speedKmh: Math.round(Number(driverWithLoc.lastLocation.speed || 0) * 3.6),
              }));
            }
          }

          if (msg.type === 'trip_status') {
            if (msg.status) {
              setRideStatus(msg.status);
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
              isDeviated: true,
              anomalyMessage: msg.message || 'Corridor deviation detected by safety shield',
            }));
          }

          if (msg.type === 'sos') {
            setSosStatus('active');
          }
        } catch {
          // Payload parsing error
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
      };

      ws.onerror = () => {
        setWsConnected(false);
      };
    }

    connectSocket().catch(() => setWsConnected(false));

    return () => {
      cancelled = true;
      if (keepaliveTimerRef.current) clearInterval(keepaliveTimerRef.current);
      if (wsRef.current) wsRef.current.close();
      if (ws) ws.close();
    };
  }, [activeTripId]);

  const handleTriggerSos = async () => {
    setSosStatus('sending');
    setSosErrorMsg(null);
    try {
      const lat = vehicleLocation?.lat ?? userLocation?.lat;
      const lng = vehicleLocation?.lng ?? userLocation?.lng;
      await safetyApi.triggerSos({
        ...(activeTripId ? { tripId: activeTripId } : {}),
        ...(lat !== undefined && lng !== undefined ? { lat, lng } : {}),
        note: 'Live commute emergency assistance request from mobile web client',
      });
      setSosStatus('active');
    } catch (err: any) {
      setSosStatus('error');
      setSosErrorMsg(err?.message || 'Failed to dispatch SOS alert.');
    }
  };

  const activeStops = carpoolDetails?.stops || tripDetails?.stops || [];
  const isCarpool = Boolean(carpoolDetails);
  const isRideLive = rideStatus === 'in_progress' || Boolean(vehicleLocation);

  const routePolyline: MapCoordinate[] = useMemo(() => {
    if (smoothCorridor.length >= 2) {
      return smoothCorridor;
    }
    if (activeStops.length >= 2) {
      return activeStops
        .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
        .map((s: any) => ({
          lat: Number(s.lat),
          lng: Number(s.lng),
        }));
    }
    return [];
  }, [smoothCorridor, activeStops]);

  const mapMarkers: SharedMapMarker[] = useMemo(() => {
    const baseMarkers: SharedMapMarker[] =
      activeStops.length > 0
        ? activeStops
            .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
            .map((s: any, idx: number) => ({
              lat: Number(s.lat),
              lng: Number(s.lng),
              label: String(idx + 1),
              title: s.name || s.stopName || `Stop ${idx + 1}`,
              color:
                idx === 0
                  ? '#0d631b'
                  : idx === activeStops.length - 1
                    ? '#ba1a1a'
                    : '#005db7',
            }))
        : smoothCorridor.length >= 2
          ? [
              {
                lat: smoothCorridor[0].lat,
                lng: smoothCorridor[0].lng,
                label: 'A',
                title: 'Origin',
                color: '#0d631b',
              },
              {
                lat: smoothCorridor[smoothCorridor.length - 1].lat,
                lng: smoothCorridor[smoothCorridor.length - 1].lng,
                label: 'B',
                title: 'Destination',
                color: '#ba1a1a',
              },
            ]
          : [];

    if (userLocation) {
      baseMarkers.push({
        lat: userLocation.lat,
        lng: userLocation.lng,
        label: 'You',
        title: 'Your Device Location',
        color: '#0284c7',
      });
    }

    return baseMarkers;
  }, [activeStops, smoothCorridor, userLocation]);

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
      : 'Active Transit Stream');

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

  return (
    <div className="relative w-full h-[calc(100vh-64px)] overflow-hidden font-sans bg-surface flex flex-col">
      {/* Top Telematics & Status Bar */}
      <div className="absolute top-2 left-4 right-4 z-20 max-w-lg mx-auto flex flex-col gap-2">
        {/* Stream & Trip Status Card */}
        <div className="bg-surface/95 backdrop-blur-md p-3 rounded-2xl shadow-md border border-outline-variant/30 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-3 h-3 rounded-full shrink-0 ${
                isRideLive && wsConnected
                  ? 'bg-emerald-600 animate-pulse'
                  : wsConnected
                    ? 'bg-primary'
                    : 'bg-surface-variant border border-outline'
              }`}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-bold text-on-surface truncate max-w-[200px]">
                  {displayRouteTitle}
                </span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-extrabold uppercase ${
                    rideStatus === 'in_progress'
                      ? 'bg-emerald-600 text-white'
                      : rideStatus === 'completed'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-surface-container-high text-on-surface-variant'
                  }`}
                >
                  {rideStatus === 'in_progress'
                    ? 'Rider Live'
                    : rideStatus.replace('_', ' ')}
                </span>
              </div>
              {sosErrorMsg && (
                <div className="text-[10px] text-red-600 font-semibold">{sosErrorMsg}</div>
              )}
              <div className="text-[10px] text-on-surface-variant flex items-center gap-1.5 truncate">
                <span>
                  {vehicleLocation
                    ? `Receiving ${driverDisplayName}'s live GPS`
                    : wsConnected
                      ? 'Connected · Waiting for rider to start ride'
                      : 'Connecting to live stream...'}
                </span>
                {participantsCount > 0 && <span>· {participantsCount} online</span>}
              </div>
            </div>
          </div>

          {/* Active Trip Selector Dropdown (Carpools + Shuttles) */}
          {totalTripChoices > 1 && (
            <select
              value={activeTripId ?? ''}
              onChange={(e) => handleSelectTrip(Number(e.target.value))}
              className="text-xs font-semibold bg-surface-container-high text-on-surface border border-outline-variant/40 rounded-xl px-2 py-1.5 outline-none cursor-pointer max-w-[135px] truncate shrink-0"
            >
              {uniqueCarpoolOptions.length > 0 && (
                <optgroup label="My Carpool Rides">
                  {uniqueCarpoolOptions.map((m) => (
                    <option key={`cp-${m.tripId}`} value={m.tripId}>
                      Carpool #{m.tripId} · {m.originName} → {m.destinationName}
                    </option>
                  ))}
                </optgroup>
              )}
              {myBookings.length > 0 && (
                <optgroup label="My Booked Shuttles">
                  {myBookings.map((b) => (
                    <option key={`mb-${b.id}`} value={b.tripId}>
                      Trip #{b.tripId} - {b.routeName}
                    </option>
                  ))}
                </optgroup>
              )}
              {availableTrips.length > 0 && (
                <optgroup label="Corridor Shuttles">
                  {availableTrips.map((t) => (
                    <option key={`tr-${t.id}`} value={t.id}>
                      Trip #{t.id} - {t.routeName}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          )}
        </div>

        {/* Optional Passenger "You" Pin Geolocation Card */}
        {geoPermission === 'prompt' && !vehicleLocation && (
          <div className="bg-surface/95 backdrop-blur-md p-2.5 rounded-2xl shadow-sm border border-primary/30 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px] text-primary">my_location</span>
              <span className="text-[11px] font-semibold text-on-surface">
                Show your pickup position on the map
              </span>
            </div>
            <button
              onClick={requestLocationPermission}
              className="px-2.5 py-1 rounded-xl bg-primary text-on-primary text-[11px] font-bold cursor-pointer whitespace-nowrap"
            >
              Show Me
            </button>
          </div>
        )}

        {/* Deviation Warning Alert if Corridor Deviation Detected */}
        {telemetry.isDeviated && (
          <div className="p-3 rounded-2xl bg-error-container text-on-error-container text-xs flex items-center justify-between shadow-md border border-error/30">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px] text-error">warning</span>
              <div>
                <span className="font-bold block">Corridor Deviation Detected</span>
                <span className="text-[10px] opacity-90">
                  {telemetry.anomalyMessage || `Vehicle is ${telemetry.distanceMeters}m off route`}
                </span>
              </div>
            </div>
            <button
              onClick={onOpenSos}
              className="bg-error text-on-error px-2.5 py-1.5 rounded-xl font-bold text-xs uppercase cursor-pointer"
            >
              Trigger SOS
            </button>
          </div>
        )}

        {/* Active Emergency SOS Alert Banner */}
        {sosStatus === 'active' && (
          <div className="p-3 rounded-2xl bg-error text-on-error text-xs flex items-center justify-between shadow-lg">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px]">e911_emergency</span>
              <span className="font-bold">Safety Dispatch Alerted · Emergency Team Responding</span>
            </div>
            <span className="text-[10px] bg-white/20 px-2 py-0.5 rounded-md font-bold">ACTIVE</span>
          </div>
        )}
      </div>

      {/* Main Real Interactive Leaflet Route Map */}
      <div className="w-full flex-1 relative">
        <SharedRouteMap
          routePolyline={routePolyline}
          markers={mapMarkers}
          liveLocation={vehicleLocation}
          liveLabel={vehicleLocation ? `${driverDisplayName.split(' ')[0]} · Live` : undefined}
          followLiveLocation={followRider}
          heightClass="h-full"
          roundedClass="rounded-none"
        />

        {/* Live Rider GPS Coordinates Pill & Auto-Follow Toggle */}
        <div className="absolute bottom-48 left-4 right-4 z-20 max-w-lg mx-auto flex items-center justify-between pointer-events-none">
          {vehicleLocation ? (
            <div className="bg-emerald-950/90 text-white backdrop-blur-md px-3 py-1.5 rounded-xl shadow-md border border-emerald-500/40 flex items-center gap-2 text-[11px] pointer-events-auto">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
              <span className="font-semibold">
                {driverDisplayName.split(' ')[0]}: {vehicleLocation.lat.toFixed(4)},{' '}
                {vehicleLocation.lng.toFixed(4)}
              </span>
            </div>
          ) : (
            <div className="bg-surface/90 backdrop-blur-md px-3 py-1.5 rounded-xl shadow-sm border border-outline-variant/30 text-[11px] text-on-surface-variant pointer-events-auto">
              Rider location appears automatically when ride starts
            </div>
          )}

          {vehicleLocation && (
            <button
              type="button"
              onClick={() => setFollowRider((v) => !v)}
              className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold shadow-md border cursor-pointer pointer-events-auto flex items-center gap-1 ${
                followRider
                  ? 'bg-primary text-on-primary border-primary'
                  : 'bg-surface/95 text-on-surface border-outline-variant/40'
              }`}
            >
              <span className="material-symbols-outlined text-[14px]">my_location</span>
              <span>{followRider ? 'Following' : 'Follow'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Floating Bottom Telematics Sheet */}
      <div className="absolute bottom-4 left-4 right-4 z-20 max-w-lg mx-auto">
        <div className="bg-surface/95 backdrop-blur-md p-4 rounded-2xl shadow-xl border border-outline-variant/30 flex flex-col gap-3">
          {/* Header Row: Driver & Vehicle Info */}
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
              <h3 className="text-base font-bold text-on-surface mt-0.5 truncate">
                {driverDisplayName} · {vehicleDisplay}
              </h3>
            </div>

            <div className="flex items-center gap-1 bg-surface-container-high px-2.5 py-1 rounded-xl text-xs font-semibold text-on-surface shrink-0">
              <span className="material-symbols-outlined text-[15px] text-primary">
                {rideStatus === 'in_progress' ? 'sensors' : 'schedule'}
              </span>
              <span>
                {rideStatus === 'in_progress'
                  ? 'En Route'
                  : carpoolDetails?.timeWindowStart ||
                    (tripDetails?.departAt
                      ? new Date(tripDetails.departAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : 'Scheduled')}
              </span>
            </div>
          </div>

          {/* Telematics Metrics Grid */}
          <div className="grid grid-cols-3 gap-2 py-2 border-y border-outline-variant/20 text-center">
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Rider Speed</span>
              <div className="text-sm font-bold text-on-surface">{telemetry.speedKmh} km/h</div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Corridor Dist</span>
              <div className="text-sm font-bold text-on-surface">
                {telemetry.distanceMeters > 0 ? `${telemetry.distanceMeters} m` : 'On Corridor'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Route Path</span>
              <div className="text-sm font-bold text-primary">
                {activeStops.length > 0 ? `${activeStops.length} Stops` : `${routePolyline.length} Pts`}
              </div>
            </div>
          </div>

          {/* Action Buttons: Emergency SOS & Driver Info */}
          <div className="flex gap-2">
            <button
              onClick={handleTriggerSos}
              disabled={sosStatus === 'sending'}
              className="flex-1 py-2.5 rounded-xl bg-error-container text-on-error-container font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm hover:brightness-95 active:scale-95 transition-all cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[18px]">emergency</span>
              <span>{sosStatus === 'sending' ? 'Dispatching...' : 'Emergency SOS'}</span>
            </button>

            <button
              onClick={() => setShowDriverModal(true)}
              className="px-4 py-2.5 rounded-xl bg-surface-container-high text-on-surface font-semibold text-xs flex items-center justify-center gap-1.5 hover:bg-surface-container-highest transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">badge</span>
              <span>{isCarpool ? 'Ride Info' : 'Driver Info'}</span>
            </button>

            {!activeBooking && !activeCarpoolMatch && onNavigateToBooking && (
              <button
                onClick={onNavigateToBooking}
                className="px-3 py-2.5 rounded-xl bg-primary/10 text-primary font-bold text-xs flex items-center justify-center gap-1 hover:bg-primary/20 transition-colors cursor-pointer"
                title="Book a seat on this route"
              >
                <span className="material-symbols-outlined text-[16px]">add_circle</span>
                <span>Book</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Driver / Carpool Information Modal */}
      {showDriverModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-outline-variant/30 flex flex-col gap-4">
            <div className="flex items-center justify-between border-b border-outline-variant/20 pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-[22px]">badge</span>
                <h4 className="font-bold text-base text-on-surface">
                  {isCarpool ? 'Carpool Host & Route Details' : 'Driver & Shuttle Details'}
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
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Ride Status</span>
                <span className="font-bold text-primary uppercase">
                  {rideStatus.replace('_', ' ')}
                </span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Safety Telematics Shield</span>
                <span className="font-bold text-primary flex items-center gap-1">
                  <span className="material-symbols-outlined text-[14px]">verified</span>
                  <span>{wsConnected ? 'Live Stream Connected' : 'Standby'}</span>
                </span>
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
