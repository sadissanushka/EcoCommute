export interface RealGpsFix {
  lat: number;
  lng: number;
  speedMps: number;
  heading: number;
  accuracyM: number;
  timestampMs: number;
}

export interface PlaceOption {
  name: string;
  lat: number;
  lng: number;
}

export function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function toRealFix(pos: GeolocationPosition, prevFix?: RealGpsFix | null): RealGpsFix {
  const lat = pos.coords.latitude;
  const lng = pos.coords.longitude;
  const accuracyM =
    pos.coords.accuracy !== null && Number.isFinite(pos.coords.accuracy)
      ? Math.max(1, Math.round(pos.coords.accuracy))
      : 15;
  const timestampMs = pos.timestamp || Date.now();

  let speedMps =
    pos.coords.speed !== null && Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0
      ? pos.coords.speed
      : -1;

  // When desktop/mobile browser omits coords.speed, derive ground speed strictly from real GPS displacement
  // only if movement exceeds sensor accuracy floor (to avoid stationary GPS jitter showing non-zero speed)
  if (speedMps < 0) {
    if (prevFix && timestampMs > prevFix.timestampMs) {
      const distM = haversineMeters(prevFix, { lat, lng });
      const dtSec = (timestampMs - prevFix.timestampMs) / 1000;
      if (dtSec >= 1 && distM > Math.max(12, accuracyM * 0.75)) {
        const computed = distM / dtSec;
        speedMps = computed <= 45 ? computed : 0;
      } else {
        speedMps = 0;
      }
    } else {
      speedMps = 0;
    }
  }

  const heading =
    pos.coords.heading !== null && Number.isFinite(pos.coords.heading)
      ? pos.coords.heading
      : 0;

  return {
    lat,
    lng,
    speedMps,
    heading,
    accuracyM,
    timestampMs,
  };
}

/**
 * Acquires the device's actual GPS coordinates via the browser / Capacitor WebView Geolocation API.
 * Never fabricates or simulates coordinates.
 */
export function acquireCurrentGpsPosition(timeoutMs = 12000): Promise<RealGpsFix> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      reject(new Error('Geolocation is not supported on this device/browser.'));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(toRealFix(pos)),
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          reject(
            new Error(
              'Location permission was denied. Click the location icon in your browser address bar and allow Location access.'
            )
          );
          return;
        }
        // Fallback to OS/Wi-Fi accuracy on laptops/desktops without dedicated GNSS hardware
        navigator.geolocation.getCurrentPosition(
          (pos2) => resolve(toRealFix(pos2)),
          (err2) => {
            reject(
              new Error(
                err2.code === err2.PERMISSION_DENIED
                  ? 'Location permission was denied. Click the location icon in your browser address bar and allow Location access.'
                  : 'Unable to acquire device GPS signal. Ensure Windows / OS Location Services are turned ON.'
              )
            );
          },
          { enableHighAccuracy: false, maximumAge: 15000, timeout: timeoutMs }
        );
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: Math.min(6000, timeoutMs) }
    );
  });
}

/**
 * Starts a continuous real-device GPS watcher that automatically adapts from GNSS high-accuracy
 * to OS/Wi-Fi positioning if high-accuracy times out on desktop browsers.
 */
export function startReliableGpsWatch(
  onFix: (fix: RealGpsFix) => void,
  onError: (err: { denied: boolean; message: string }) => void
): () => void {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    onError({ denied: false, message: 'Geolocation is unsupported in this browser.' });
    return () => {};
  }

  let watchId: number | null = null;
  let stopped = false;
  let lastFix: RealGpsFix | null = null;
  let usingHighAccuracy = true;

  const attachWatch = (highAccuracy: boolean) => {
    if (stopped) return;
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    usingHighAccuracy = highAccuracy;

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (stopped) return;
        const fix = toRealFix(pos, lastFix);
        lastFix = fix;
        onFix(fix);
      },
      (err) => {
        if (stopped) return;
        if (err.code === err.PERMISSION_DENIED) {
          onError({
            denied: true,
            message:
              'Location permission denied. Allow Location access in your browser address bar to use live GPS.',
          });
          return;
        }
        // If high-accuracy GNSS timed out or was unavailable (common on Windows Wi-Fi), switch cleanly to OS positioning
        if (usingHighAccuracy) {
          attachWatch(false);
          return;
        }
        if (!lastFix) {
          onError({
            denied: false,
            message:
              'Waiting for OS Location Services. Check that Location is enabled in your device settings.',
          });
        }
      },
      highAccuracy
        ? { enableHighAccuracy: true, maximumAge: 3000, timeout: 8000 }
        : { enableHighAccuracy: false, maximumAge: 10000, timeout: 20000 }
    );
  };

  // Trigger immediate initial read + continuous watcher
  acquireCurrentGpsPosition(10000)
    .then((fix) => {
      if (stopped) return;
      lastFix = fix;
      onFix(fix);
    })
    .catch((e: any) => {
      if (stopped || lastFix) return;
      const msg = String(e?.message || 'Unable to read GPS');
      if (msg.toLowerCase().includes('denied')) {
        onError({ denied: true, message: msg });
      }
    });

  attachWatch(true);

  return () => {
    stopped = true;
    if (watchId !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
  };
}

/**
 * Reverse-geocodes real latitude/longitude into a readable street/locality label via OpenStreetMap Nominatim.
 */
export async function reverseGeocodeName(lat: number, lng: number): Promise<string> {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=17`,
      {
        headers: { Accept: 'application/json' },
      }
    );
    if (res.ok) {
      const data = await res.json();
      const addr = data?.address || {};
      const primary =
        addr.road ||
        addr.pedestrian ||
        addr.neighbourhood ||
        addr.suburb ||
        addr.quarter ||
        addr.village ||
        addr.town ||
        data?.name;
      const secondary =
        addr.suburb && addr.suburb !== primary
          ? addr.suburb
          : addr.city || addr.town || addr.municipality || '';
      if (primary && secondary) {
        return `${primary}, ${secondary}`;
      }
      if (primary) {
        return String(primary);
      }
      if (typeof data?.display_name === 'string' && data.display_name.trim()) {
        return data.display_name.split(',').slice(0, 2).join(',').trim();
      }
    }
  } catch {
    // Offline fallback uses exact real coordinates
  }
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

/**
 * Searches real street/place coordinates in Sri Lanka using OpenStreetMap Nominatim.
 */
export async function searchRealPlaces(query: string): Promise<PlaceOption[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=lk&limit=5&q=${encodeURIComponent(trimmed)}`,
      {
        headers: { Accept: 'application/json' },
      }
    );
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list
      .filter((item: any) => Number.isFinite(Number(item?.lat)) && Number.isFinite(Number(item?.lon)))
      .map((item: any) => ({
        name:
          String(item.display_name || '')
            .split(',')
            .slice(0, 2)
            .join(',')
            .trim() || `${Number(item.lat).toFixed(4)}, ${Number(item.lon).toFixed(4)}`,
        lat: Number(item.lat),
        lng: Number(item.lon),
      }));
  } catch {
    return [];
  }
}
