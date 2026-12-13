import { PermissionsAndroid, Platform } from 'react-native';
import Geolocation from '@react-native-community/geolocation';
import { create } from 'zustand';
import { API_CONFIG, refreshAccessToken } from '../api/client';
import { useAuthStore } from '../store/authStore';
import { GpsFix, MyBooking, fixFromPosition, safetyWsUrl } from '../lib/tracking';
import { RefreshResult, SafetyServerMessage, SafetySocket, SocketStatus } from './safetySocket';

/**
 * Foreground live trip tracking (Module 4). While the app is open on a trip, GPS fixes from the
 * device are streamed to safety-service over the WebSocket, which runs corridor/stall/trip-end
 * detection and broadcasts alerts. The last fix and the core trip id are kept so a manual SOS
 * from the Safety screen is bound to the trip and carries the position.
 *
 * Foreground only: no background location permission or foreground service is requested, so
 * Android stops delivering fixes once the app is backgrounded.
 */

export type LocationPermission = 'unknown' | 'granted' | 'denied';

interface TrackingState {
  status: SocketStatus;
  detail: string | null;
  booking: MyBooking | null;
  coreTripId: number | null;
  lastFix: GpsFix | null;
  lastAlert: SafetyServerMessage | null;
  permission: LocationPermission;
  gpsError: string | null;
}

export const useTrackingStore = create<TrackingState>(() => ({
  status: 'idle',
  detail: null,
  booking: null,
  coreTripId: null,
  lastFix: null,
  lastAlert: null,
  permission: 'unknown',
  gpsError: null,
}));

/** Optional explicit socket URL (e.g. wss://api.example.lk/ws); otherwise derived from the API base. */
let wsUrlOverride: string | null = null;
export function setSafetyWsUrl(url: string | null): void {
  wsUrlOverride = url;
}

let socket: SafetySocket | null = null;
let watchId: number | null = null;

/**
 * Token refresh for the socket's 4401. A refused refresh (4xx from /auth/refresh, or no refresh
 * token) ends the session exactly like a REST 401 does; a network failure is retried later.
 */
async function refreshForSocket(): Promise<RefreshResult> {
  try {
    await refreshAccessToken();
    return 'refreshed';
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === undefined && useAuthStore.getState().refreshToken) return 'unavailable';
    await useAuthStore.getState().logout();
    return 'expired';
  }
}

const ALERT_TYPES = new Set(['anomaly', 'admin_alert', 'sos', 'sos_status', 'trip_end', 'error']);

async function ensureLocationPermission(): Promise<LocationPermission> {
  if (Platform.OS !== 'android') return 'granted';
  const result = await PermissionsAndroid.requestMultiple([
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION,
  ]);
  const fine = result[PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];
  const coarse = result[PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION];
  return fine === PermissionsAndroid.RESULTS.GRANTED || coarse === PermissionsAndroid.RESULTS.GRANTED
    ? 'granted'
    : 'denied';
}

function stopGps(): void {
  if (watchId !== null) Geolocation.clearWatch(watchId);
  watchId = null;
}

function startGps(): void {
  if (watchId !== null) return;
  watchId = Geolocation.watchPosition(
    (position) => {
      const fix = fixFromPosition(position);
      useTrackingStore.setState({ lastFix: fix, gpsError: null });
      socket?.sendFix(fix);
    },
    (error) => {
      useTrackingStore.setState({
        gpsError: error.code === error.PERMISSION_DENIED ? 'Location permission denied' : error.message,
      });
    },
    { enableHighAccuracy: true, distanceFilter: 5, interval: 3000, fastestInterval: 1000, maximumAge: 5000, timeout: 20000 }
  );
}

/** Starts tracking the given booking's shuttle trip. Resolves to false if permission was refused. */
export async function startTracking(booking: MyBooking): Promise<boolean> {
  stopTracking();
  const permission = await ensureLocationPermission();
  useTrackingStore.setState({
    permission,
    booking,
    coreTripId: null,
    lastAlert: null,
    gpsError: null,
    detail: null,
  });
  if (permission !== 'granted') {
    useTrackingStore.setState({ status: 'refused', detail: 'Location permission is required for live tracking' });
    return false;
  }

  Geolocation.setRNConfiguration({ skipPermissionRequests: true, authorizationLevel: 'whenInUse', locationProvider: 'auto' });

  socket = new SafetySocket(
    safetyWsUrl(API_CONFIG.baseURL, wsUrlOverride),
    () => useAuthStore.getState().accessToken,
    booking.trip_id,
    {
      onStatus: (status, detail) => {
        useTrackingStore.setState({ status, detail: detail ?? null });
        if (status === 'ended' || status === 'refused') stopGps();
      },
      onJoined: (coreTripId) => useTrackingStore.setState({ coreTripId }),
      onServerMessage: (message) => {
        if (ALERT_TYPES.has(message.type)) useTrackingStore.setState({ lastAlert: message });
      },
    },
    { WebSocketImpl: WebSocket as any, refreshToken: refreshForSocket }
  );
  socket.start();
  startGps();
  return true;
}

export function stopTracking(): void {
  stopGps();
  socket?.stop();
  socket = null;
  useTrackingStore.setState({ status: 'idle', detail: null, coreTripId: null });
}

// Never keep streaming a signed-out user's location.
useAuthStore.subscribe((state) => {
  if (!state.isAuthenticated && (socket || watchId !== null)) stopTracking();
});
