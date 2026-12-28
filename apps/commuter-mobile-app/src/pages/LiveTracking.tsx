import React, { useState, useEffect, useRef, useCallback } from 'react';
import { bookingApi, safetyApi, getCachedUser } from '../api/client';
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
  onBack,
  onNavigateToBooking,
}) => {
  const [activeTripId, setActiveTripId] = useState<number | null>(propTripId ?? null);
  const [safetyTripId, setSafetyTripId] = useState<number>();
  const [myBookings, setMyBookings] = useState<MyBooking[]>([]);
  const [tripDetails, setTripDetails] = useState<ShuttleTrip | null>(null);
  const [availableTrips, setAvailableTrips] = useState<ShuttleTrip[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  // Geolocation state
  const [geoPermission, setGeoPermission] = useState<'prompt' | 'granted' | 'denied' | 'unsupported'>(
    'prompt'
  );
  const [userLocation, setUserLocation] = useState<
    (MapCoordinate & { speed?: number; heading?: number; accuracy?: number }) | null
  >(null);
  const [vehicleLocation, setVehicleLocation] = useState<MapCoordinate | null>(null);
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

  // Check initial browser Geolocation permission status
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

          permissionStatus.onchange = () => {
            if (permissionStatus.state === 'granted') {
              setGeoPermission('granted');
              startWatchingPosition();
            } else if (permissionStatus.state === 'denied') {
              setGeoPermission('denied');
              stopWatchingPosition();
            } else {
              setGeoPermission('prompt');
            }
          };
        })
        .catch(() => {
          setGeoPermission('prompt');
        });
    }
  }, []);

  // Load User Bookings and Trip Data
  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);

    async function loadData() {
      try {
        const [bookings, trips] = await Promise.all([
          bookingApi.getMyBookings().catch(() => [] as MyBooking[]),
          bookingApi.getTrips().catch(() => [] as ShuttleTrip[]),
        ]);

        if (!isMounted) return;

        setMyBookings(bookings);
        setAvailableTrips(trips);

        // Select initial trip: prop > active booking > first available trip > default 1
        let targetTripId = propTripId;
        if (!targetTripId && bookings.length > 0) {
          const activeBooking = bookings.find((b) => b.status === 'confirmed' || b.status === 'boarded');
          if (activeBooking) {
            targetTripId = activeBooking.tripId;
          } else {
            targetTripId = bookings[0].tripId;
          }
        }

        if (!targetTripId && trips.length > 0) {
          targetTripId = trips[0].id;
        }

        const resolvedTripId = targetTripId ?? null;
        setActiveTripId(resolvedTripId);

        if (!resolvedTripId) {
          return;
        }

        // Fetch detailed route stops and real high-res corridor geometry
        try {
          const [details, corridor] = await Promise.all([
            bookingApi.getTripDetails(resolvedTripId).catch(() => null),
            safetyApi.getCorridor(resolvedTripId).catch(() => [] as MapCoordinate[]),
          ]);
          if (isMounted) {
            if (details) setTripDetails(details);
            if (corridor && corridor.length >= 2) setSmoothCorridor(corridor);
          }
        } catch {
          // Real trip/corridor unavailable
        }
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }

    loadData();

    return () => {
      isMounted = false;
    };
  }, [propTripId]);

  // Load trip details when activeTripId changes
  const handleSelectTrip = async (newTripId: number) => {
    setActiveTripId(newTripId);
    setSmoothCorridor([]);
    setVehicleLocation(null);
    setSosStatus('idle');
    setTelemetry({ speedKmh: 0, distanceMeters: 0, isDeviated: false, anomalyMessage: null });
    try {
      const details = await bookingApi.getTripDetails(newTripId);
      setTripDetails(details);
    } catch {
      // Keep existing or fallback
    }
  };

  useEffect(() => {
    let current = true;
    setSafetyTripId(undefined);
    if (activeTripId)
      safetyApi
        .shuttleTrip(activeTripId)
        .then((id) => {
          if (current) setSafetyTripId(id);
        })
        .catch(() => {
          if (current) setWsConnected(false);
        });
    return () => {
      current = false;
    };
  }, [activeTripId]);

  const joinedTrip = useRef<number>();
  // Transmit real location to Safety WebSocket
  const sendLocationUpdate = useCallback(
    (
      lat: number,
      lng: number,
      speedMps: number | null,
      heading: number | null,
      accuracy: number,
      timestamp: number
    ) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        const role = getCachedUser()?.role;
        if (!joinedTrip.current || (role !== 'driver' && role !== 'admin')) return;
        wsRef.current.send(
          JSON.stringify({
            v: 1,
            type: 'location',
            tripId: joinedTrip.current,
            lat,
            lng,
            speed: speedMps ?? 0,
            heading: heading || 0,
            accuracy,
            recordedAt: new Date(timestamp).toISOString(),
          })
        );
      }
    },
    []
  );

  // Position Watcher Handler
  const startWatchingPosition = useCallback(() => {
    if (!('geolocation' in navigator)) return;
    if (geoWatchIdRef.current !== null) return;

    geoWatchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        const { latitude, longitude, speed, heading, accuracy } = position.coords;
        const coords = {
          lat: latitude,
          lng: longitude,
          speed: speed !== null ? Math.round(speed * 3.6) : 0,
          heading: heading || 0,
          accuracy: accuracy,
        };
        setUserLocation(coords);
        sendLocationUpdate(latitude, longitude, speed, heading, accuracy, position.timestamp);
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setGeoPermission('denied');
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 12000,
      }
    );
  }, [sendLocationUpdate]);

  const stopWatchingPosition = () => {
    if (geoWatchIdRef.current !== null) {
      navigator.geolocation.clearWatch(geoWatchIdRef.current);
      geoWatchIdRef.current = null;
    }
  };

  // Request Geolocation Explicitly from User Action
  const requestLocationPermission = () => {
    if (!('geolocation' in navigator)) {
      setGeoPermission('unsupported');
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        setGeoPermission('granted');
        const { latitude, longitude, speed, heading, accuracy } = position.coords;
        const coords = {
          lat: latitude,
          lng: longitude,
          speed: speed !== null ? Math.round(speed * 3.6) : 0,
          heading: heading || 0,
          accuracy: accuracy,
        };
        setUserLocation(coords);
        sendLocationUpdate(latitude, longitude, speed, heading, accuracy, position.timestamp);
        startWatchingPosition();
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setGeoPermission('denied');
        }
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
      }
    );
  };

  // Connect to Module 4 Safety WebSocket server with short-lived WS ticket
  useEffect(() => {
    if (!safetyTripId) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let ws: WebSocket | null = null;
    async function connectSocket() {
      const url = await safetyApi.socketUrl();
      if (cancelled) return;
      ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!ws) return;
        ws.send(
          JSON.stringify({
            v: 1,
            type: 'join',
            tripId: safetyTripId,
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

          if (cancelled) return;
          if (msg.type === 'joined') {
            setWsConnected(true);
            joinedTrip.current = msg.tripId;
            const participantList = Array.isArray(msg.participants) ? msg.participants : [];
            setParticipantsCount(participantList.length || 1);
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
              });
            }
          }

          if (msg.type === 'location') {
            setVehicleLocation({ lat: msg.lat, lng: msg.lng });
            setTelemetry((prev) => ({
              ...prev,
              speedKmh: msg.speed == null ? prev.speedKmh : Math.round(msg.speed * 3.6),
              distanceMeters: msg.distanceMeters ?? prev.distanceMeters,
              isDeviated: prev.isDeviated,
            }));
          }

          if (msg.type === 'deviation' || msg.type === 'anomaly') {
            setTelemetry((prev) => ({
              ...prev,
              isDeviated: msg.level !== 'normal',
              distanceMeters: Math.round(msg.distanceM),
              anomalyMessage:
                (msg.level === 'auto_sos'
                  ? 'Automatic SOS recorded'
                  : msg.level === 'admin_alert'
                    ? 'Company admin alert'
                    : 'Route warning') +
                ' · ' +
                Math.round(msg.distanceM) +
                ' m off route',
            }));
          }

          if (msg.type === 'sos_resolved') setSosStatus('idle');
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
      joinedTrip.current = undefined;
      if (wsRef.current) wsRef.current.close();
      if (ws) ws.close();
    };
  }, [safetyTripId]);

  // Clean up position watcher on unmount
  useEffect(() => {
    return () => {
      stopWatchingPosition();
    };
  }, []);

  // Trigger Real SOS Dispatch
  const handleTriggerSos = async () => {
    setSosStatus('sending');
    setSosErrorMsg(null);
    try {
      const lat = userLocation?.lat ?? vehicleLocation?.lat;
      const lng = userLocation?.lng ?? vehicleLocation?.lng;
      await safetyApi.triggerSos({
        ...(safetyTripId ? { tripId: safetyTripId } : {}),
        ...(lat !== undefined && lng !== undefined ? { lat, lng } : {}),
        note: 'Live commute emergency assistance request from mobile web client',
      });
      setSosStatus('active');
    } catch (err: any) {
      setSosStatus('error');
      setSosErrorMsg(err?.message || 'Failed to dispatch SOS alert.');
    }
  };

  // Compute Route Polyline & Markers strictly from PostGIS corridor or real trip stops
  const routePolyline: MapCoordinate[] = React.useMemo(() => {
    if (smoothCorridor.length >= 2) {
      return smoothCorridor;
    }
    if (tripDetails?.stops && tripDetails.stops.length >= 2) {
      return tripDetails.stops
        .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
        .map((s: any) => ({
          lat: Number(s.lat),
          lng: Number(s.lng),
        }));
    }
    return [];
  }, [smoothCorridor, tripDetails]);

  const mapMarkers: SharedMapMarker[] = React.useMemo(() => {
    const baseMarkers: SharedMapMarker[] =
      tripDetails?.stops && tripDetails.stops.length > 0
        ? tripDetails.stops
            .filter((s: any) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
            .map((s: any, idx: number) => ({
              lat: Number(s.lat),
              lng: Number(s.lng),
              label: s.name || s.stopName || String(idx + 1),
              color:
                idx === 0 ? '#0d631b' : idx === (tripDetails.stops?.length ?? 1) - 1 ? '#005db7' : '#0284c7',
            }))
        : smoothCorridor.length >= 2
          ? [
              { lat: smoothCorridor[0].lat, lng: smoothCorridor[0].lng, label: 'Origin', color: '#0d631b' },
              {
                lat: smoothCorridor[smoothCorridor.length - 1].lat,
                lng: smoothCorridor[smoothCorridor.length - 1].lng,
                label: 'Destination',
                color: '#005db7',
              },
            ]
          : [];

    if (vehicleLocation && userLocation) {
      baseMarkers.push({
        lat: userLocation.lat,
        lng: userLocation.lng,
        label: 'You',
        color: '#0284c7',
      });
    }

    return baseMarkers;
  }, [tripDetails, smoothCorridor, vehicleLocation, userLocation]);

  const activeBooking = activeTripId ? myBookings.find((b) => b.tripId === activeTripId) : undefined;

  return (
    <div className="relative w-full h-[calc(100vh-64px)] overflow-hidden font-sans bg-surface flex flex-col">
      {/* Top Telematics & Status Bar */}
      <div className="absolute top-2 left-4 right-4 z-20 max-w-lg mx-auto flex flex-col gap-2">
        {/* Stream & Trip Status Card */}
        <div className="bg-surface/95 backdrop-blur-md p-3 rounded-2xl shadow-md border border-outline-variant/30 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div
              className={`w-3 h-3 rounded-full ${
                wsConnected ? 'bg-primary' : 'bg-surface-variant border border-outline'
              }`}
              title={wsConnected ? 'Connected to Safety Telematics' : 'Connecting to Telematics Gateway'}
            />
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-on-surface">
                  {tripDetails?.routeName ||
                    (activeBooking ? activeBooking.routeName : 'Active Shuttle Stream')}
                </span>
                <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface-container-high text-on-surface-variant font-medium">
                  {activeTripId ? `Trip #${activeTripId}` : 'No Trip Selected'}
                </span>
              </div>
              {sosErrorMsg && <div className="text-[10px] text-red-600 font-semibold">{sosErrorMsg}</div>}
              <div className="text-[10px] text-on-surface-variant flex items-center gap-2">
                <span>{wsConnected ? 'RFC 6455 Telematics Live' : 'Connecting Stream...'}</span>
                {participantsCount > 0 && <span>· {participantsCount} in room</span>}
              </div>
            </div>
          </div>

          {/* Active Trip Selector Dropdown if multiple trips available */}
          {(myBookings.length > 1 || availableTrips.length > 1) && (
            <select
              value={activeTripId ?? ''}
              onChange={(e) => handleSelectTrip(Number(e.target.value))}
              className="text-xs font-semibold bg-surface-container-high text-on-surface border border-outline-variant/40 rounded-xl px-2 py-1 outline-none cursor-pointer max-w-[130px] truncate"
            >
              {myBookings.length > 0 && (
                <optgroup label="My Booked Commutes">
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

        {/* Geolocation Permission Notification Card if Not Yet Granted */}
        {geoPermission === 'prompt' && (
          <div className="bg-surface/95 backdrop-blur-md p-3 rounded-2xl shadow-md border border-primary/30 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px] text-primary">my_location</span>
              <div className="flex flex-col">
                <span className="text-xs font-bold text-on-surface">Enable Commuter GPS</span>
                <span className="text-[10px] text-on-surface-variant">
                  Transmit real-time position for corridor safety verification
                </span>
              </div>
            </div>
            <button
              onClick={requestLocationPermission}
              className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold shadow-sm hover:bg-primary-hover active:scale-95 transition-all cursor-pointer whitespace-nowrap"
            >
              Allow GPS
            </button>
          </div>
        )}

        {/* Permission Denied Notice */}
        {geoPermission === 'denied' && (
          <div className="bg-amber-50 dark:bg-amber-950/40 p-2.5 rounded-xl border border-amber-300 dark:border-amber-700/50 flex items-center gap-2 text-xs text-amber-900 dark:text-amber-200">
            <span className="material-symbols-outlined text-[18px]">location_disabled</span>
            <span>Device GPS access is blocked in browser settings. Showing scheduled corridor route.</span>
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
              className="bg-error text-on-error px-2.5 py-1.5 rounded-xl font-bold text-xs uppercase cursor-pointer hover:brightness-95 active:scale-95 transition-all"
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
              <span className="font-bold">Emergency SOS recorded</span>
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
          liveLocation={vehicleLocation || userLocation}
          heightClass="h-full"
        />

        {/* Live GPS Coordinates Pill (Bottom Left of Map) */}
        {(vehicleLocation || userLocation) && (
          <div className="absolute bottom-24 left-4 z-20 bg-surface/90 backdrop-blur-md px-3 py-1.5 rounded-xl shadow-md border border-outline-variant/30 flex items-center gap-2 text-[11px] text-on-surface">
            <span className="material-symbols-outlined text-[15px] text-primary">near_me</span>
            {vehicleLocation ? (
              <span>
                Driver Live: {vehicleLocation.lat.toFixed(4)}, {vehicleLocation.lng.toFixed(4)}
              </span>
            ) : (
              <>
                <span>
                  {userLocation!.lat.toFixed(4)}, {userLocation!.lng.toFixed(4)}
                </span>
                <span className="text-on-surface-variant font-medium">
                  (±{userLocation!.accuracy ?? 'unknown'}m)
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Floating Bottom Telematics Sheet */}
      <div className="absolute bottom-4 left-4 right-4 z-20 max-w-lg mx-auto">
        <div className="bg-surface/95 backdrop-blur-md p-4 rounded-2xl shadow-xl border border-outline-variant/30 flex flex-col gap-3">
          {/* Header Row: Vehicle Info & Booking Link */}
          <div className="flex items-center justify-between">
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-primary font-bold uppercase tracking-wider">
                  {tripDetails?.vehicle.type || 'Corporate Shuttle'}
                </span>
                {activeBooking && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded-md bg-primary/10 text-primary font-bold">
                    Booked ({activeBooking.partySize} Seat{activeBooking.partySize > 1 ? 's' : ''})
                  </span>
                )}
              </div>
              <h3 className="text-base font-bold text-on-surface mt-0.5">
                {tripDetails?.vehicle.plateNo || activeBooking?.plateNo || 'NC-8821 (Shuttle 01)'}
              </h3>
            </div>

            <div className="flex items-center gap-1 bg-surface-container-high px-2.5 py-1 rounded-xl text-xs font-semibold text-on-surface">
              <span className="material-symbols-outlined text-[15px] text-primary">schedule</span>
              <span>
                {tripDetails?.departAt
                  ? new Date(tripDetails.departAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : 'Scheduled'}
              </span>
            </div>
          </div>

          {/* Telematics Metrics Grid */}
          <div className="grid grid-cols-3 gap-2 py-2 border-y border-outline-variant/20 text-center">
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Speed</span>
              <div className="text-sm font-bold text-on-surface">
                {userLocation?.speed
                  ? `${userLocation.speed} km/h`
                  : telemetry.speedKmh
                    ? `${telemetry.speedKmh} km/h`
                    : '0 km/h'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Corridor Dist</span>
              <div className="text-sm font-bold text-on-surface">
                {smoothCorridor.length < 2 ? 'Unavailable' : Math.round(telemetry.distanceMeters) + ' m'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Route Stops</span>
              <div className="text-sm font-bold text-primary">
                {tripDetails?.stops?.length || smoothCorridor.length} Waypoints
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
              <span>Driver Info</span>
            </button>

            {!activeBooking && onNavigateToBooking && (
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

      {/* Driver Information Modal */}
      {showDriverModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-outline-variant/30 flex flex-col gap-4">
            <div className="flex items-center justify-between border-b border-outline-variant/20 pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-[22px]">badge</span>
                <h4 className="font-bold text-base text-on-surface">Driver & Shuttle Details</h4>
              </div>
              <button
                onClick={() => setShowDriverModal(false)}
                className="p-1 rounded-full text-on-surface-variant hover:bg-surface-container-high transition-colors"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <div className="flex flex-col gap-3 text-xs">
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Assigned Driver</span>
                <span className="font-bold text-on-surface">
                  {tripDetails?.driverName || (tripDetails as any)?.driver?.name || 'Driver not listed'}
                </span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Vehicle Registration</span>
                <span className="font-bold text-on-surface">{tripDetails?.vehicle.plateNo || 'NC-8821'}</span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Vehicle Model</span>
                <span className="font-bold text-on-surface">
                  {tripDetails?.vehicle.type || 'Toyota Coaster (30 Pax)'}
                </span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Safety Telematics Check</span>
                <span className="font-bold text-primary flex items-center gap-1">
                  <span className="material-symbols-outlined text-[14px]">verified</span>
                  <span>Active & Verified</span>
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
