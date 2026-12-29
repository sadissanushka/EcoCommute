export interface RealGpsFix {
  lat: number;
  lng: number;
  speedMps: number;
  heading: number;
  accuracyM: number;
}

export interface PlaceOption {
  name: string;
  lat: number;
  lng: number;
}

/**
 * Acquires the device's actual GPS coordinates via the browser / Capacitor WebView Geolocation API.
 * Never fabricates or simulates coordinates. Throws an Error if permission is denied or unavailable.
 */
export function acquireCurrentGpsPosition(timeoutMs = 12000): Promise<RealGpsFix> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      reject(new Error('Geolocation is not supported on this device/browser.'));
      return;
    }

    const toFix = (pos: GeolocationPosition): RealGpsFix => ({
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      speedMps: pos.coords.speed !== null && pos.coords.speed >= 0 ? pos.coords.speed : 0,
      heading: pos.coords.heading !== null && Number.isFinite(pos.coords.heading) ? pos.coords.heading : 0,
      accuracyM: pos.coords.accuracy !== null && Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : 15,
    });

    // Try high-accuracy GNSS first; if indoor desktop Wi-Fi location times out, retry once with standard accuracy
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(toFix(pos)),
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          reject(new Error('Location permission was denied. Please allow location access in your browser/device settings.'));
          return;
        }
        navigator.geolocation.getCurrentPosition(
          (pos2) => resolve(toFix(pos2)),
          (err2) => {
            reject(
              new Error(
                err2.code === err2.PERMISSION_DENIED
                  ? 'Location permission was denied. Please allow location access in your browser/device settings.'
                  : 'Unable to acquire a real GPS signal. Check that device Location Services are turned on.'
              )
            );
          },
          { enableHighAccuracy: false, maximumAge: 10000, timeout: timeoutMs }
        );
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: Math.min(6000, timeoutMs) }
    );
  });
}

/**
 * Reverse-geocodes real latitude/longitude into a readable street/locality label via OpenStreetMap Nominatim.
 */
export async function reverseGeocodeName(lat: number, lng: number): Promise<string> {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=16`,
      {
        headers: { Accept: 'application/json' },
      }
    );
    if (res.ok) {
      const data = await res.json();
      const addr = data?.address || {};
      const primary =
        addr.road ||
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
  return `GPS (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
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
        name: String(item.display_name || '')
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
