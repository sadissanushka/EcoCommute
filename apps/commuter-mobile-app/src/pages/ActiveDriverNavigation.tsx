import React, { useState, useEffect, useRef } from 'react';
import { SharedRouteMap, MapCoordinate } from '../components/SharedRouteMap';
import { bookingApi, safetyApi } from '../api/client';
import { ShuttleTrip } from '../types';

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
  const [trip, setTrip] = useState<ShuttleTrip | null>(null);
  const [speed, setSpeed] = useState<number>(0);
  const [routePolyline, setRoutePolyline] = useState<MapCoordinate[]>([]);
  const [currentPos, setCurrentPos] = useState<{ lat: number; lng: number } | null>(null);
  const [alert, setAlert] = useState('');
  const safetyId = useRef<number>();
  const [geoNotice, setGeoNotice] = useState<string | null>(null);
  const [wsActive, setWsActive] = useState<boolean>(false);
  const wsRef = useRef<WebSocket | null>(null);
  const wsJoinedRef = useRef<boolean>(false);
  const latestGeoRef = useRef<{
    lat: number;
    lng: number;
    speed: number;
    heading: number;
    accuracy: number;
    recordedAt: string;
  } | null>(null);

  const publishLatestLocation = () => {
    const geo = latestGeoRef.current;
    const ws = wsRef.current;
    if (!tripId || !geo || !ws || ws.readyState !== WebSocket.OPEN || !wsJoinedRef.current) {
      return;
    }
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'location',
        tripId: safetyId.current,
        lat: geo.lat,
        lng: geo.lng,
        speed: geo.speed,
        heading: geo.heading,
        accuracy: geo.accuracy,
        recordedAt: geo.recordedAt,
      })
    );
  };

  useEffect(() => {
    if (!tripId) return;
    bookingApi
      .getTripDetails(tripId)
      .then((details) => setTrip(details))
      .catch(() => {});

    safetyApi
      .getCorridor(tripId)
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) {
          setRoutePolyline(data);
        }
      })
      .catch((err) => console.warn('Failed to fetch corridor for navigation:', err));
  }, [tripId]);

  useEffect(() => {
    if (!tripId) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    wsJoinedRef.current = false;
    latestGeoRef.current = null;
    setAlert('');
    setRoutePolyline([]);
    async function connectTelemetry() {
      const resolved = await safetyApi.shuttleTrip(tripId!);
      if (cancelled) return;
      safetyId.current = resolved;
      const url = await safetyApi.socketUrl();
      if (cancelled) return;
      ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onopen = () => {
        ws?.send(JSON.stringify({ v: 1, type: 'join', tripId: resolved }));
      };
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'deviation')
            setAlert(
              msg.level === 'normal'
                ? ''
                : msg.level.replace('_', ' ').toUpperCase() +
                    ' · ' +
                    Math.round(msg.distanceM) +
                    ' m off route'
            );
          if (msg.type === 'error') setAlert('Telemetry update failed');
          if (cancelled) return;
          if (msg.type === 'joined') {
            setWsActive(true);
            wsJoinedRef.current = true;
            publishLatestLocation();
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
    return () => {
      cancelled = true;
      wsJoinedRef.current = false;
      wsRef.current?.close();
      ws?.close();
    };
  }, [tripId]);

  useEffect(() => {
    let watchId: number | null = null;
    if (navigator.geolocation) {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          setGeoNotice(null);
          const spdKmh =
            pos.coords.speed !== null && pos.coords.speed >= 0 ? Math.round(pos.coords.speed * 3.6) : 0;
          setSpeed(spdKmh);
          const nextPos = { lat: pos.coords.latitude, lng: pos.coords.longitude };
          setCurrentPos(nextPos);
          latestGeoRef.current = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            speed: pos.coords.speed ?? 0,
            heading: pos.coords.heading ?? 0,
            accuracy: pos.coords.accuracy,
            recordedAt: new Date(pos.timestamp).toISOString(),
          };
          publishLatestLocation();
        },
        (err) => {
          setGeoNotice(err.message || 'GPS telemetry unavailable');
          setSpeed(0);
        },
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 5000 }
      );
    } else {
      setGeoNotice('Geolocation is unsupported in this browser.');
    }
    return () => {
      if (watchId !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, [tripId]);

  if (!tripId) {
    return (
      <div className="max-w-md mx-auto px-4 pt-8 pb-24 font-sans text-slate-900">
        <div className="bg-white border border-slate-200 rounded-2xl p-6 text-center space-y-3">
          <span className="material-symbols-outlined text-[32px] text-slate-400">navigation</span>
          <h2 className="text-sm font-bold">No Active Trip Selected</h2>
          <p className="text-xs text-slate-600">Select an assigned trip from Driver Dashboard to start corridor navigation.</p>
          <button
            type="button"
            onClick={onBack}
            className="px-4 py-2 rounded-xl bg-green-700 text-white text-xs font-bold cursor-pointer"
          >
            Back to Driver Dashboard
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="relative w-full h-[calc(100vh-64px)] overflow-hidden font-sans bg-slate-50 flex flex-col">
      {/* Top Floating Turn-by-Turn HUD Card */}
      <div className="absolute top-3 left-4 right-4 z-30 max-w-md mx-auto">
        <div className="bg-green-700 text-white rounded-2xl p-3.5 flex items-center justify-between gap-3 border border-green-800">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-green-800 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[28px] text-white font-bold">navigation</span>
            </div>
            <div className="min-w-0">
              <div className="text-[10px] uppercase font-bold text-green-100">
                {trip?.routeName || `Trip #${tripId}`}
              </div>
              <p className="text-xs font-semibold leading-tight truncate">
                {trip ? `${trip.originName} → ${trip.destinationName}` : 'Follow designated PostGIS corridor'}
              </p>
              <p className="text-[10px] text-green-100 truncate">
                {alert || geoNotice || (wsActive ? 'Telemetry Streaming Live' : 'Connecting Telemetry...')}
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

      {/* Floating Speed Indicator */}
      <div className="absolute left-4 top-24 z-20 flex flex-col items-center">
        <div className="bg-white rounded-xl px-3 py-1.5 flex flex-col items-center text-center border border-slate-200">
          <span className="text-2xl font-bold text-slate-900 leading-none">{speed}</span>
          <span className="text-[9px] uppercase font-bold text-slate-600 tracking-wider mt-0.5">
            KM/H
          </span>
        </div>
      </div>

      {/* Floating Map Controls */}
      <div className="absolute right-4 top-24 z-20 flex flex-col gap-2">
        {onScanPassClick && (
          <button
            type="button"
            onClick={onScanPassClick}
            className="w-10 h-10 rounded-xl bg-green-700 text-white flex items-center justify-center cursor-pointer"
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
          markers={
            routePolyline.length >= 2
              ? [
                  { lat: routePolyline[0].lat, lng: routePolyline[0].lng, label: trip?.originName || 'Origin', color: '#15803d' },
                  {
                    lat: routePolyline[routePolyline.length - 1].lat,
                    lng: routePolyline[routePolyline.length - 1].lng,
                    label: trip?.destinationName || 'Destination',
                    color: '#005db7',
                  },
                ]
              : []
          }
          liveLocation={currentPos ? { lat: currentPos.lat, lng: currentPos.lng, heading: 90 } : undefined}
          heightClass="h-full"
        />
      </div>

      {/* Floating Bottom Navigation Info Sheet */}
      <div className="absolute bottom-4 left-4 right-4 z-20 max-w-md mx-auto">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <span className="text-[10px] text-green-700 font-bold uppercase tracking-wider">
                Destination
              </span>
              <h3 className="text-base font-bold text-slate-900 mt-0.5 truncate">
                {trip?.destinationName || 'Scheduled Stop'}
              </h3>
            </div>
            <div className="bg-green-50 text-green-800 border border-green-200 px-2.5 py-1 rounded-xl text-xs font-bold">
              {trip?.arriveAt
                ? `ETA ${new Date(trip.arriveAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                : trip?.status || 'Active'}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 py-2 border-y border-slate-100 text-center">
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Corridor Pts</span>
              <div className="text-sm font-bold text-slate-900">{routePolyline.length}</div>
            </div>
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Status</span>
              <div className="text-sm font-bold text-slate-900 uppercase">{trip?.status || '--'}</div>
            </div>
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Corridor Shield</span>
              <div className="text-sm font-bold text-green-700">{wsActive ? 'Engaged' : 'Offline'}</div>
            </div>
          </div>

          <div className="flex gap-2">
            {onScanPassClick && (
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
              onClick={onBack}
              className="flex-1 py-2.5 rounded-xl bg-green-700 text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">flag</span>
              <span>Exit Nav</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
