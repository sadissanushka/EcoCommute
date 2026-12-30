import { SavedPlaceCoord, UserPreferences } from '../types';
import { haversineMeters } from './geolocation';

const DAY_INDEX_TO_ID = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function isValidCoord(coord?: SavedPlaceCoord | null): coord is SavedPlaceCoord {
  return Boolean(
    coord &&
      Number.isFinite(Number(coord.lat)) &&
      Number.isFinite(Number(coord.lng)) &&
      Math.abs(Number(coord.lat)) <= 90 &&
      Math.abs(Number(coord.lng)) <= 180
  );
}

/**
 * Normalizes '08:00 AM', '05:30 PM', or '17:30' into 'HH:mm' (24-hour) for HTML time inputs & API payloads.
 */
export function to24HourTime(raw?: string, fallback = '08:00'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  const match12 = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (match12) {
    let hours = parseInt(match12[1], 10);
    const mins = match12[2];
    const period = match12[3].toUpperCase();
    if (period === 'PM' && hours < 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;
    return `${String(hours).padStart(2, '0')}:${mins}`;
  }
  const match24 = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    const hours = Math.min(23, Math.max(0, parseInt(match24[1], 10)));
    const mins = Math.min(59, Math.max(0, parseInt(match24[2], 10)));
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  }
  return fallback;
}

/**
 * Formats a 'HH:mm' or '08:00 AM' time string into clean 12-hour display (e.g. '08:00 AM').
 */
export function format12HourTime(raw?: string, fallback = '08:00'): string {
  const hhmm = to24HourTime(raw, fallback);
  const [hStr, mStr] = hhmm.split(':');
  const h = parseInt(hStr, 10);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${mStr} ${period}`;
}

export interface ActiveCommutePlan {
  hasSavedRoute: boolean;
  hasHome: boolean;
  hasOffice: boolean;
  direction: 'to_office' | 'to_home';
  directionLabel: string;
  originName: string;
  originCoord: SavedPlaceCoord | null;
  destinationName: string;
  destinationCoord: SavedPlaceCoord | null;
  targetTime24: string;
  targetTime12: string;
  nextDateIso: string;
  isScheduledToday: boolean;
  commuteDays: string[];
  transitMode: 'shuttle' | 'carpool' | 'multimodal';
  proximityAlerts: boolean;
  proximityRadiusM: number;
  womenOnly: boolean;
}

function toLocalIsoDate(d: Date): string {
  const yr = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${yr}-${mo}-${da}`;
}

/**
 * Computes the user's active commute direction, origin/destination, and next scheduled date
 * based on their saved Commute Preferences and current local device clock.
 */
export function resolveActiveCommutePlan(
  prefs?: UserPreferences | null,
  now = new Date()
): ActiveCommutePlan {
  const homeName = (prefs?.homeAddress || '').trim();
  const officeName = (prefs?.officeAddress || prefs?.workHub || '').trim();
  const homeCoord = isValidCoord(prefs?.homeCoord)
    ? { lat: Number(prefs!.homeCoord!.lat), lng: Number(prefs!.homeCoord!.lng) }
    : null;
  const officeCoord = isValidCoord(prefs?.officeCoord)
    ? { lat: Number(prefs!.officeCoord!.lat), lng: Number(prefs!.officeCoord!.lng) }
    : null;

  const hasHome = Boolean(homeName || homeCoord);
  const hasOffice = Boolean(officeName || officeCoord);
  const hasSavedRoute = hasHome && hasOffice;

  const commuteDays =
    Array.isArray(prefs?.commuteDays) && prefs!.commuteDays!.length > 0
      ? prefs!.commuteDays!
      : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

  const isEveningWindow = now.getHours() >= 13;
  const direction: 'to_office' | 'to_home' = isEveningWindow ? 'to_home' : 'to_office';

  const morning24 = to24HourTime(prefs?.morningTime, '08:00');
  const evening24 = to24HourTime(prefs?.eveningTime, '17:30');
  const targetTime24 = direction === 'to_office' ? morning24 : evening24;
  const targetTime12 = format12HourTime(targetTime24);

  const todayId = DAY_INDEX_TO_ID[now.getDay()];
  const isScheduledToday = commuteDays.includes(todayId);

  // Determine the next matching scheduled date (today if scheduled & window still ahead, else next scheduled day)
  const [targetH, targetM] = targetTime24.split(':').map((n) => parseInt(n, 10));
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const targetMinutes = targetH * 60 + targetM;

  let nextDate = new Date(now);
  if (!isScheduledToday || nowMinutes > targetMinutes + 90) {
    for (let offset = 1; offset <= 7; offset++) {
      const candidate = new Date(now);
      candidate.setDate(now.getDate() + offset);
      const dayId = DAY_INDEX_TO_ID[candidate.getDay()];
      if (commuteDays.includes(dayId)) {
        nextDate = candidate;
        break;
      }
    }
  }

  const originName = direction === 'to_office' ? homeName : officeName;
  const originCoord = direction === 'to_office' ? homeCoord : officeCoord;
  const destinationName = direction === 'to_office' ? officeName : homeName;
  const destinationCoord = direction === 'to_office' ? officeCoord : homeCoord;

  const transitMode = prefs?.transitMode || 'shuttle';
  const proximityAlerts = prefs?.proximityAlerts ?? true;
  const proximityRadiusM =
    typeof prefs?.proximityRadiusM === 'number' && prefs.proximityRadiusM >= 100
      ? prefs.proximityRadiusM
      : 500;
  const womenOnly = Boolean(prefs?.womenOnly);

  return {
    hasSavedRoute,
    hasHome,
    hasOffice,
    direction,
    directionLabel: direction === 'to_office' ? 'Morning · Home → Office' : 'Evening · Office → Home',
    originName,
    originCoord,
    destinationName,
    destinationCoord,
    targetTime24,
    targetTime12,
    nextDateIso: toLocalIsoDate(nextDate),
    isScheduledToday,
    commuteDays,
    transitMode,
    proximityAlerts,
    proximityRadiusM,
    womenOnly,
  };
}

/**
 * Matches a saved Home or Office place (by real GPS coordinate first, or stop-name text match second)
 * to the closest corporate shuttle stop in PostGIS/shuttle corridors.
 */
export function findNearestShuttleStop(
  stops: { name: string; lat: number; lng: number }[],
  placeName?: string,
  placeCoord?: SavedPlaceCoord | null
): { stop: { name: string; lat: number; lng: number }; distanceM: number } | null {
  if (!stops || stops.length === 0) return null;

  if (isValidCoord(placeCoord)) {
    let best = stops[0];
    let minD = Infinity;
    for (const st of stops) {
      const d = haversineMeters(placeCoord, st);
      if (d < minD) {
        minD = d;
        best = st;
      }
    }
    return { stop: best, distanceM: Math.round(minD) };
  }

  const query = (placeName || '').trim().toLowerCase();
  if (!query) return null;

  const matched = stops.find(
    (s) =>
      s.name.toLowerCase().includes(query) ||
      query.includes(s.name.toLowerCase().split(' ')[0])
  );
  if (matched) {
    return { stop: matched, distanceM: 0 };
  }
  return null;
}
