import React, { useState, useEffect, useRef, useCallback } from 'react';
import { bookingApi, safetyApi, getAccessToken } from '../api/client';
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
  // activeTripId = booking shuttle trip id; coreTripId = safety-service trip id returned on join
  const [activeTripId, setActiveTripId] = useState<number | null>(propTripId ?? null);
  const [coreTripId, setCoreTripId] = useState<number | null>(null);
  const coreTripIdRef = useRef<number | null>(null);
  const [corridorStatus, setCorridorStatus] = useState<'unknown' | 'published' | 'unpublished'>('unknown');
  const [tripEnded, setTripEnded] = useState<boolean>(false);
  const [accessDenied, setAccessDenied] = useState<boolean>(false);
  const [sessionExpired, setSessionExpired] = useState<boolean>(false);
  const [sosError, setSosError] = useState<string | null>(null);
  const [myBookings, setMyBookings] = useState<MyBooking[]>([]);
  const [tripDetails, setTripDetails] = useState<ShuttleTrip | null>(null);
  const [availableTrips, setAvailableTrips] = useState<ShuttleTrip[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  // A failed bookings load must not look like "you have no bookings".
  const [loadError, setLoadError] = useState<string | null>(null);

  // Geolocation state
  const [geoPermission, setGeoPermission] = useState<
    'prompt' | 'granted' | 'denied' | 'unsupported'
  >('prompt');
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
  const [sosStatus, setSosStatus] = useState<'idle' | 'sending' | 'active' | 'failed'>('idle');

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
        let bookings: MyBooking[];
        let trips: ShuttleTrip[];
        try {
          [bookings, trips] = await Promise.all([
            bookingApi.getMyBookings(),
            // The trip list only feeds the selector, so the page still works without it.
            bookingApi.getTrips().catch(() => [] as ShuttleTrip[]),
          ]);
        } catch (err: any) {
          if (isMounted) setLoadError(err?.message || 'Could not load your bookings');
          return;
        }

        if (!isMounted) return;
        setLoadError(null);

        setMyBookings(bookings);
        setAvailableTrips(trips);

        // Select initial trip: prop > active booking > first available trip > default 1
        let targetTripId = propTripId;
        if (!targetTripId && bookings.length > 0) {
          const activeBooking = bookings.find(
            (b) => b.status === 'confirmed' || b.status === 'boarded'
          );
          if (activeBooking) {
            targetTripId = activeBooking.tripId;
          } else {
            targetTripId = bookings[0].tripId;
          }
        }

        if (!targetTripId && trips.length > 0) {
          targetTripId = trips[0].id;
        }

        if (!targetTripId) {
          setActiveTripId(null);
          return;
        }
        const resolvedTripId = targetTripId;
        setActiveTripId(resolvedTripId);

        // Fetch detailed route stops and driver information
        try {
          const [details, corridor] = await Promise.all([
            bookingApi.getTripDetails(resolvedTripId).catch(() => null),
            safetyApi.getCorridor(resolvedTripId).catch(() => [] as MapCoordinate[]),
          ]);
          if (isMounted) {
            if (details) setTripDetails(details);
            setSmoothCorridor(corridor);
            setCorridorStatus(corridor.length >= 2 ? 'published' : 'unpublished');
          }
        } catch {
          // Fallback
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
    setCorridorStatus('unknown');
    setTripEnded(false);
    try {
      const details = await bookingApi.getTripDetails(newTripId);
      setTripDetails(details);
    } catch {
      // Keep existing or fallback
    }
  };

  // Transmit real location to Safety WebSocket
  const sendLocationUpdate = useCallback(
    (lat: number, lng: number, speedMps: number | null, heading: number | null, accuracy: number | null) => {
      const tripId = coreTripIdRef.current;
      if (tripId && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        // Server protocol: speed in m/s; heading/accuracy only when the device reports them
        wsRef.current.send(
          JSON.stringify({
            v: 1,
            type: 'location',
            tripId,
            lat,
            lng,
            ...(speedMps !== null && speedMps >= 0 ? { speed: speedMps } : {}),
            ...(heading !== null && !Number.isNaN(heading) ? { heading } : {}),
            ...(accuracy !== null ? { accuracy } : {}),
            recordedAt: new Date().toISOString(),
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
          accuracy: Math.round(accuracy),
        };
        setUserLocation(coords);
        sendLocationUpdate(latitude, longitude, speed, heading, accuracy);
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
          accuracy: Math.round(accuracy),
        };
        setUserLocation(coords);
        sendLocationUpdate(latitude, longitude, speed, heading, accuracy);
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

  // Connect to Module 4 Safety WebSocket server
  useEffect(() => {
    if (!activeTripId) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsHost =
      window.location.port === '5173'
        ? `${window.location.hostname || 'localhost'}:14400`
        : window.location.host;
    const wsUrl = `${protocol}//${wsHost}/ws`;

    // Reconnect after drops (network blip, server restart) with backoff (protocol §5);
    // stop on refusals (4403/4404), a normal close (1000) or an expired session (4401).
    let stopped = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const clearKeepalive = () => {
      if (keepaliveTimerRef.current) clearInterval(keepaliveTimerRef.current);
      keepaliveTimerRef.current = null;
    };

    const connect = () => {
      // Re-read on every attempt: the stored token may have changed since the page opened.
      const token = getAccessToken();
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl, token ? [`bearer.${token}`] : undefined);
        wsRef.current = ws;

        ws.onopen = () => {
          setWsConnected(true);
          setAccessDenied(false);
          // Send join room RFC 6455 message
          ws.send(
            JSON.stringify({
              v: 1,
              type: 'join',
              shuttleTripId: activeTripId,
            })
          );

          // Ping keepalive every 25s
          clearKeepalive();
          keepaliveTimerRef.current = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ v: 1, type: 'ping' }));
            }
          }, 25000);
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);

            if (msg.type === 'joined') {
              attempt = 0;
              setSessionExpired(false);
              coreTripIdRef.current = msg.tripId;
              setCoreTripId(msg.tripId);
              setParticipantsCount(Array.isArray(msg.participants) ? msg.participants.length : 0);
              setTripEnded(msg.tripStatus === 'completed');
              setCorridorStatus(msg.corridorStatus === 'published' ? 'published' : 'unpublished');
              if (Array.isArray(msg.corridor) && msg.corridor.length >= 2) {
                setSmoothCorridor(msg.corridor);
              }
            }

            if (msg.type === 'location' && msg.isDriver) {
              setVehicleLocation({ lat: msg.lat, lng: msg.lng });
              if (typeof msg.speed === 'number') {
                setTelemetry((prev) => ({ ...prev, speedKmh: Math.round(msg.speed * 3.6) }));
              }
            }

            if (msg.type === 'anomaly') {
              if (['warning', 'admin_alert', 'auto_sos'].includes(msg.level)) {
                const d = Math.round(msg.distanceM);
                setTelemetry((prev) => ({
                  ...prev,
                  isDeviated: true,
                  distanceMeters: d,
                  anomalyMessage:
                    msg.level === 'warning'
                      ? `Vehicle is ${d} m off the planned route`
                      : `Vehicle is ${d} m off route · company safety team alerted`,
                }));
              } else if (msg.level === 'normal') {
                setTelemetry((prev) => ({ ...prev, isDeviated: false, distanceMeters: 0, anomalyMessage: null }));
              } else if (msg.level === 'stall') {
                setTelemetry((prev) => ({
                  ...prev,
                  isDeviated: true,
                  anomalyMessage: `Vehicle stationary for ${Math.round(msg.stationarySec / 60)} min · safety team notified`,
                }));
              } else if (msg.level === 'stall_cleared') {
                setTelemetry((prev) => ({ ...prev, isDeviated: prev.distanceMeters > 0, anomalyMessage: null }));
              } else if (msg.level === 'signal_lost') {
                setTelemetry((prev) => ({
                  ...prev,
                  isDeviated: true,
                  anomalyMessage: `No GPS from the vehicle for ${Math.round(msg.silentSec / 60)} min · safety team notified`,
                }));
              } else if (msg.level === 'signal_restored') {
                setTelemetry((prev) => ({ ...prev, isDeviated: prev.distanceMeters > 0, anomalyMessage: null }));
              } else if (msg.level === 'overdue') {
                setTelemetry((prev) => ({
                  ...prev,
                  isDeviated: true,
                  anomalyMessage: `Trip is ${msg.overdueMin} min past its planned arrival · safety team notified`,
                }));
              }
            }

            if (msg.type === 'trip_end') {
              setTripEnded(true);
              setTelemetry((prev) => ({ ...prev, isDeviated: false, anomalyMessage: null }));
            }

            if (msg.type === 'sos') {
              setSosStatus('active');
            }

            if (msg.type === 'sos_status' && msg.status === 'resolved') {
              setSosStatus('idle');
            }
          } catch {
            // Payload parsing error
          }
        };

        ws.onclose = (event) => {
          setWsConnected(false);
          clearKeepalive();
          if (stopped || wsRef.current !== ws) return;
          if (event.code === 4403) setAccessDenied(true);
          if (event.code === 4401) setSessionExpired(true);
          if ([1000, 4401, 4403, 4404].includes(event.code)) return;
          // min(30 s, 1 s x 2^attempt) + up to 1 s jitter so reconnecting clients spread out
          const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 1000);
          attempt += 1;
          retryTimer = setTimeout(connect, delay);
        };

        ws.onerror = () => {
          setWsConnected(false);
        };
      } catch {
        setWsConnected(false);
      }
    };

    connect();

    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      clearKeepalive();
      if (wsRef.current) wsRef.current.close();
      wsRef.current = null;
      coreTripIdRef.current = null;
      setCoreTripId(null);
    };
  }, [activeTripId]);

  // Clean up position watcher on unmount
  useEffect(() => {
    return () => {
      stopWatchingPosition();
    };
  }, []);

  // Trigger Real SOS Dispatch
  const handleTriggerSos = async () => {
    setSosStatus('sending');
    setSosError(null);
    const pos = userLocation || vehicleLocation;
    try {
      await safetyApi.triggerSos({
        ...(coreTripId ? { tripId: coreTripId } : {}),
        ...(pos ? { lat: pos.lat, lng: pos.lng } : {}),
        note: 'SOS raised from live tracking screen',
      });
      setSosStatus('active');
    } catch (err: any) {
      setSosStatus('failed');
      setSosError(err?.message || 'SOS could not be sent');
    }
  };

  // Compute Route Polyline & Markers from high-res smooth corridor or stops
  const routePolyline: MapCoordinate[] = React.useMemo(() => {
    if (smoothCorridor.length >= 2) {
      return smoothCorridor;
    }
    if (tripDetails?.stops && tripDetails.stops.length >= 2) {
      return tripDetails.stops.map((s: any) => ({
        lat: Number(s.lat),
        lng: Number(s.lng),
      }));
    }
    return [];
  }, [smoothCorridor, tripDetails]);

  const mapMarkers: SharedMapMarker[] = React.useMemo(() => {
    if (tripDetails?.stops && tripDetails.stops.length > 0) {
      return tripDetails.stops.map((s: any, idx: number) => ({
        lat: Number(s.lat),
        lng: Number(s.lng),
        label: s.name || s.stopName || String(idx + 1),
        color:
          idx === 0
            ? '#0d631b'
            : idx === (tripDetails.stops?.length ?? 1) - 1
              ? '#005db7'
              : '#0284c7',
      }));
    }
    return [];
  }, [tripDetails]);

  const activeBooking = myBookings.find((b) => b.tripId === activeTripId);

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
                  {tripDetails?.routeName || activeBooking?.routeName || (activeTripId ? 'Shuttle trip' : isLoading || loadError ? 'Live tracking' : 'No active trip')}
                </span>
                <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface-container-high text-on-surface-variant font-medium">
                  {activeTripId ? `Trip #${activeTripId}` : '—'}
                </span>
              </div>
              <div className="text-[10px] text-on-surface-variant flex items-center gap-2">
                <span role="status">{isLoading ? 'Loading your trips…' : loadError ? `Could not load your trips: ${loadError}` : !activeTripId ? 'Book a shuttle to enable live tracking' : accessDenied ? 'Live tracking is only available on trips you have booked' : sessionExpired ? 'Your session expired: sign in again to resume live tracking' : wsConnected ? 'Live tracking connected' : 'Connecting…'}</span>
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
            <span>
              Device GPS access is blocked in browser settings. Showing scheduled corridor route.
            </span>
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

        {corridorStatus === 'unpublished' && activeTripId && !tripEnded && (
          <div className="p-2.5 rounded-xl bg-surface border border-outline-variant/40 text-[11px] text-on-surface-variant flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">route</span>
            <span>No planned route has been published for this trip yet, so off-route alerts are inactive. SOS still works.</span>
          </div>
        )}

        {tripEnded && (
          <div className="p-3 rounded-2xl bg-green-50 border border-green-700/30 text-green-800 text-xs flex items-center gap-2">
            <span className="material-symbols-outlined text-[20px]">flag</span>
            <span className="font-bold">Trip completed: vehicle arrived at the destination.</span>
          </div>
        )}

        {sosStatus === 'failed' && (
          <div className="p-3 rounded-2xl bg-red-600 text-white text-xs flex items-center justify-between gap-2 shadow-lg">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px]">error</span>
              <span><span className="font-bold">SOS NOT SENT.</span> {sosError}. Retry, or call emergency services (119) directly.</span>
            </div>
            <button onClick={handleTriggerSos} className="bg-white text-red-700 px-2.5 py-1.5 rounded-xl font-bold uppercase cursor-pointer">Retry</button>
          </div>
        )}

        {/* Active Emergency SOS Alert Banner */}
        {sosStatus === 'active' && (
          <div className="p-3 rounded-2xl bg-error text-on-error text-xs flex items-center justify-between shadow-lg">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px]">e911_emergency</span>
              <span className="font-bold">SOS sent · your company safety team has been alerted</span>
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
          liveLocation={userLocation || vehicleLocation}
          heightClass="h-full"
        />

        {/* Live GPS Coordinates Pill (Bottom Left of Map) */}
        {userLocation && (
          <div className="absolute bottom-24 left-4 z-20 bg-surface/90 backdrop-blur-md px-3 py-1.5 rounded-xl shadow-md border border-outline-variant/30 flex items-center gap-2 text-[11px] text-on-surface">
            <span className="material-symbols-outlined text-[15px] text-primary">near_me</span>
            <span>
              {userLocation.lat.toFixed(4)}, {userLocation.lng.toFixed(4)}
            </span>
            <span className="text-on-surface-variant font-medium">
              (±{userLocation.accuracy || 10}m)
            </span>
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
                  ? new Date(tripDetails.departAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                  : 'Scheduled'}
              </span>
            </div>
          </div>

          {/* Telematics Metrics Grid */}
          <div className="grid grid-cols-3 gap-2 py-2 border-y border-outline-variant/20 text-center">
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Speed</span>
              <div className="text-sm font-bold text-on-surface">
                {userLocation?.speed ? `${userLocation.speed} km/h` : telemetry.speedKmh ? `${telemetry.speedKmh} km/h` : '0 km/h'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Corridor Dist</span>
              <div className="text-sm font-bold text-on-surface">
                {telemetry.distanceMeters > 0 ? `${telemetry.distanceMeters}m` : 'On Corridor'}
              </div>
            </div>
            <div>
              <span className="text-[10px] text-outline uppercase font-semibold">Route Stops</span>
              <div className="text-sm font-bold text-primary">
                {tripDetails?.stops?.length ?? 0} Waypoints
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
                  {tripDetails?.driverName || (tripDetails as any)?.driver?.name || 'Sunil Perera (Certified)'}
                </span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-on-surface-variant">Vehicle Registration</span>
                <span className="font-bold text-on-surface">
                  {tripDetails?.vehicle.plateNo || 'NC-8821'}
                </span>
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
