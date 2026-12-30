import { useSafetyPreference } from '../components/SafetyPreferences';
import React, { useState, useEffect, useMemo } from 'react';
import { SavedPlaceCoord, User } from '../types';
import { safetyApi, authApi, routingApi } from '../api/client';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import {
  acquireCurrentGpsPosition,
  reverseGeocodeName,
  searchRealPlaces,
  PlaceOption,
} from '../utils/geolocation';
import {
  format12HourTime,
  isValidCoord,
  to24HourTime,
} from '../utils/commutePreferences';

interface CommutePreferencesProps {
  user?: User | null;
  onUserUpdated?: (user: User) => void;
  onBack?: () => void;
}

const WEEK_DAYS = [
  { id: 'Mon', short: 'M', label: 'Monday' },
  { id: 'Tue', short: 'T', label: 'Tuesday' },
  { id: 'Wed', short: 'W', label: 'Wednesday' },
  { id: 'Thu', short: 'T', label: 'Thursday' },
  { id: 'Fri', short: 'F', label: 'Friday' },
  { id: 'Sat', short: 'S', label: 'Saturday' },
  { id: 'Sun', short: 'S', label: 'Sunday' },
];

const PROXIMITY_RADIUS_OPTIONS = [
  { value: 300, label: '300 m' },
  { value: 500, label: '500 m' },
  { value: 1000, label: '1 km' },
];

export const CommutePreferences: React.FC<CommutePreferencesProps> = ({
  user,
  onUserUpdated,
}) => {
  const [homeAddress, setHomeAddress] = useState(user?.preferences?.homeAddress || '');
  const [homeCoord, setHomeCoord] = useState<SavedPlaceCoord | null>(
    isValidCoord(user?.preferences?.homeCoord) ? user!.preferences!.homeCoord! : null
  );
  const [homeResults, setHomeResults] = useState<PlaceOption[]>([]);

  const [officeAddress, setOfficeAddress] = useState(
    user?.preferences?.officeAddress || user?.preferences?.workHub || ''
  );
  const [officeCoord, setOfficeCoord] = useState<SavedPlaceCoord | null>(
    isValidCoord(user?.preferences?.officeCoord) ? user!.preferences!.officeCoord! : null
  );
  const [officeResults, setOfficeResults] = useState<PlaceOption[]>([]);

  const [editingRoute, setEditingRoute] = useState<boolean>(
    () => !(user?.preferences?.homeAddress && (user?.preferences?.officeAddress || user?.preferences?.workHub))
  );
  const [mapPickTarget, setMapPickTarget] = useState<'home' | 'office'>('home');
  const [locatingField, setLocatingField] = useState<'home' | 'office' | null>(null);

  const [routePath, setRoutePath] = useState<MapCoordinate[]>([]);
  const [routeStats, setRouteStats] = useState<{ distanceKm: number; etaMin: number } | null>(null);

  const [morningTime, setMorningTime] = useState(() =>
    to24HourTime(user?.preferences?.morningTime, '08:00')
  );
  const [eveningTime, setEveningTime] = useState(() =>
    to24HourTime(user?.preferences?.eveningTime, '17:30')
  );
  const [selectedDays, setSelectedDays] = useState<string[]>(
    user?.preferences?.commuteDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
  );
  const [selectedMode, setSelectedMode] = useState<'shuttle' | 'carpool' | 'multimodal'>(
    user?.preferences?.transitMode || 'shuttle'
  );
  const [defaultVehicle, setDefaultVehicle] = useState(user?.preferences?.defaultVehicle || '');
  const [proximityAlerts, setProximityAlerts] = useState<boolean>(
    user?.preferences?.proximityAlerts ?? true
  );
  const [proximityRadiusM, setProximityRadiusM] = useState<number>(
    user?.preferences?.proximityRadiusM || 500
  );
  const safetyPreference = useSafetyPreference();
  const [womenOnly, setWomenOnly] = useState<boolean>(Boolean(user?.preferences?.womenOnly));
  useEffect(() => {
    if (safetyPreference.data) setWomenOnly(safetyPreference.data.womenOnly);
  }, [safetyPreference.data]);

  const [saving, setSaving] = useState(false);
  const [toastMessage, setToastMessage] = useState<{ text: string; isError?: boolean } | null>(
    null
  );

  useEffect(() => {
    if (user?.preferences) {
      setHomeAddress(user.preferences.homeAddress || '');
      setHomeCoord(isValidCoord(user.preferences.homeCoord) ? user.preferences.homeCoord : null);
      setOfficeAddress(user.preferences.officeAddress || user.preferences.workHub || '');
      setOfficeCoord(
        isValidCoord(user.preferences.officeCoord) ? user.preferences.officeCoord : null
      );
      setMorningTime(to24HourTime(user.preferences.morningTime, '08:00'));
      setEveningTime(to24HourTime(user.preferences.eveningTime, '17:30'));
      if (Array.isArray(user.preferences.commuteDays) && user.preferences.commuteDays.length > 0) {
        setSelectedDays(user.preferences.commuteDays);
      }
      if (user.preferences.transitMode) {
        setSelectedMode(user.preferences.transitMode);
      }
      setDefaultVehicle(user.preferences.defaultVehicle || '');
      if (user.preferences.proximityAlerts !== undefined) {
        setProximityAlerts(user.preferences.proximityAlerts);
      }
      if (typeof user.preferences.proximityRadiusM === 'number') {
        setProximityRadiusM(user.preferences.proximityRadiusM);
      }
    }
  }, [user]);

  // Compute real OSM street route whenever both Home and Office real coordinates exist
  useEffect(() => {
    if (!isValidCoord(homeCoord) || !isValidCoord(officeCoord)) {
      setRoutePath([]);
      setRouteStats(null);
      return;
    }
    let cancelled = false;
    routingApi
      .computeRoute({
        origin: homeCoord,
        destination: officeCoord,
        algorithm: 'astar',
        mode: 'time',
      })
      .then((res) => {
        if (!cancelled && res.path?.length >= 2) {
          setRoutePath(res.path);
          setRouteStats({
            distanceKm: Number((res.distanceM / 1000).toFixed(1)),
            etaMin: Math.max(1, Math.round((res.etaSeconds || 60) / 60)),
          });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [homeCoord?.lat, homeCoord?.lng, officeCoord?.lat, officeCoord?.lng]);

  const handleUseRealGps = async (target: 'home' | 'office') => {
    try {
      setToastMessage(null);
      setLocatingField(target);
      const fix = await acquireCurrentGpsPosition(12000);
      const label = await reverseGeocodeName(fix.lat, fix.lng);
      if (target === 'home') {
        setHomeCoord({ lat: fix.lat, lng: fix.lng });
        setHomeAddress(label);
        setHomeResults([]);
        setMapPickTarget('office');
      } else {
        setOfficeCoord({ lat: fix.lat, lng: fix.lng });
        setOfficeAddress(label);
        setOfficeResults([]);
      }
    } catch (err: any) {
      setToastMessage({
        text: err?.message || 'Unable to acquire device GPS coordinates.',
        isError: true,
      });
    } finally {
      setLocatingField(null);
    }
  };

  const handleAddressSearch = async (target: 'home' | 'office', value: string) => {
    if (target === 'home') {
      setHomeAddress(value);
      setHomeCoord(null);
      const results = await searchRealPlaces(value);
      setHomeResults(results);
    } else {
      setOfficeAddress(value);
      setOfficeCoord(null);
      const results = await searchRealPlaces(value);
      setOfficeResults(results);
    }
  };

  const handleMapClick = async (coord: MapCoordinate) => {
    if (!editingRoute) return;
    setToastMessage(null);
    const label = await reverseGeocodeName(coord.lat, coord.lng);
    if (mapPickTarget === 'home') {
      setHomeCoord({ lat: coord.lat, lng: coord.lng });
      setHomeAddress(label);
      setHomeResults([]);
      setMapPickTarget('office');
    } else {
      setOfficeCoord({ lat: coord.lat, lng: coord.lng });
      setOfficeAddress(label);
      setOfficeResults([]);
    }
  };

  const toggleDay = (d: string) => {
    setSelectedDays((prev) =>
      prev.includes(d) ? prev.filter((item) => item !== d) : [...prev, d]
    );
  };

  const mapMarkers: SharedMapMarker[] = useMemo(() => {
    const list: SharedMapMarker[] = [];
    if (isValidCoord(homeCoord)) {
      list.push({
        lat: homeCoord.lat,
        lng: homeCoord.lng,
        label: 'H',
        title: `Home Pickup: ${homeAddress || `${homeCoord.lat.toFixed(4)}, ${homeCoord.lng.toFixed(4)}`}`,
        color: '#0d631b',
      });
    }
    if (isValidCoord(officeCoord)) {
      list.push({
        lat: officeCoord.lat,
        lng: officeCoord.lng,
        label: 'W',
        title: `Office Hub: ${officeAddress || `${officeCoord.lat.toFixed(4)}, ${officeCoord.lng.toFixed(4)}`}`,
        color: '#005db7',
      });
    }
    return list;
  }, [homeCoord, officeCoord, homeAddress, officeAddress]);

  const handleSave = async () => {
    try {
      setSaving(true);
      setToastMessage(null);

      let resolvedHomeCoord = homeCoord;
      let resolvedHomeName = homeAddress.trim();
      if (!isValidCoord(resolvedHomeCoord) && resolvedHomeName) {
        const found = await searchRealPlaces(resolvedHomeName);
        if (found.length > 0) {
          resolvedHomeCoord = { lat: found[0].lat, lng: found[0].lng };
          resolvedHomeName = found[0].name;
          setHomeCoord(resolvedHomeCoord);
          setHomeAddress(resolvedHomeName);
        }
      }

      let resolvedOfficeCoord = officeCoord;
      let resolvedOfficeName = officeAddress.trim();
      if (!isValidCoord(resolvedOfficeCoord) && resolvedOfficeName) {
        const found = await searchRealPlaces(resolvedOfficeName);
        if (found.length > 0) {
          resolvedOfficeCoord = { lat: found[0].lat, lng: found[0].lng };
          resolvedOfficeName = found[0].name;
          setOfficeCoord(resolvedOfficeCoord);
          setOfficeAddress(resolvedOfficeName);
        }
      }

      if (
        isValidCoord(resolvedHomeCoord) &&
        isValidCoord(resolvedOfficeCoord) &&
        Math.hypot(
          resolvedHomeCoord.lat - resolvedOfficeCoord.lat,
          resolvedHomeCoord.lng - resolvedOfficeCoord.lng
        ) < 0.0005
      ) {
        setToastMessage({
          text: 'Home Pickup and Office Hub must be at different locations.',
          isError: true,
        });
        return;
      }

      const activeDays = selectedDays.length > 0 ? selectedDays : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

      const safety = await safetyApi.preferences(womenOnly);
      const updatedUser = await authApi.updateMe({
        preferences: {
          homeAddress: resolvedHomeName,
          homeCoord: isValidCoord(resolvedHomeCoord) ? resolvedHomeCoord : null,
          officeAddress: resolvedOfficeName,
          workHub: resolvedOfficeName,
          officeCoord: isValidCoord(resolvedOfficeCoord) ? resolvedOfficeCoord : null,
          commuteDays: activeDays,
          morningTime: to24HourTime(morningTime, '08:00'),
          eveningTime: to24HourTime(eveningTime, '17:30'),
          transitMode: selectedMode,
          defaultVehicle: defaultVehicle.trim(),
          proximityAlerts,
          proximityRadiusM,
          womenOnly: safety.womenOnly,
        },
      });

      if (onUserUpdated) {
        onUserUpdated(updatedUser);
      }
      setEditingRoute(false);
      setToastMessage({
        text: 'Commute route, coordinates & schedule saved! All shuttle, carpool, and tracking screens are now synced.',
      });
      setTimeout(() => setToastMessage(null), 4000);
    } catch (err: any) {
      setToastMessage({
        text: err.message || 'Failed to save commute preferences.',
        isError: true,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-lg mx-auto w-full px-4 py-3 pb-24 space-y-4 font-sans text-on-surface">
      {/* Card 1: Daily Route & Real GPS/Map Coordinates */}
      <div className="bg-surface-container-lowest rounded-xl p-4 shadow-sm border border-outline-variant/25 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-on-surface">Daily Route</h2>
            {routeStats && (
              <p className="text-[11px] font-semibold text-primary">
                {routeStats.distanceKm} km OSM road corridor · ~{routeStats.etaMin} min drive
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => setEditingRoute((v) => !v)}
            className="text-secondary text-xs font-semibold px-2.5 py-1 rounded-lg bg-secondary/10 hover:bg-secondary/20 transition-colors cursor-pointer"
          >
            {editingRoute ? 'Done' : 'Edit'}
          </button>
        </div>

        <div className="flex flex-col gap-2.5">
          {/* Home Pickup */}
          <div className="relative flex flex-col gap-1.5 p-2.5 rounded-lg bg-surface-container-low">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-full bg-primary/15 flex items-center justify-center shrink-0 text-primary font-bold text-xs">
                  H
                </div>
                <span className="text-[11px] text-on-surface-variant font-semibold">
                  Home Pickup
                  {isValidCoord(homeCoord) && (
                    <span className="font-mono text-primary ml-1">
                      ({homeCoord.lat.toFixed(4)}, {homeCoord.lng.toFixed(4)})
                    </span>
                  )}
                </span>
              </div>
              {editingRoute && (
                <button
                  type="button"
                  onClick={() => handleUseRealGps('home')}
                  disabled={locatingField === 'home'}
                  className="text-[11px] font-bold text-primary flex items-center gap-0.5 hover:underline cursor-pointer shrink-0"
                >
                  <span className="material-symbols-outlined text-[14px]">my_location</span>
                  <span>{locatingField === 'home' ? 'Reading GPS...' : 'Use My GPS'}</span>
                </button>
              )}
            </div>

            {editingRoute ? (
              <>
                <input
                  type="text"
                  value={homeAddress}
                  onFocus={() => setMapPickTarget('home')}
                  onChange={(e) => handleAddressSearch('home', e.target.value)}
                  placeholder="Tap 'Use My GPS', search street/suburb, or tap map..."
                  className="w-full text-xs font-medium text-on-surface bg-surface-container-lowest px-2.5 py-2 rounded-lg border border-outline-variant/40 outline-none"
                />
                {homeResults.length > 0 && (
                  <div className="absolute top-full left-0 right-0 z-30 mt-1 bg-white border border-outline-variant/40 rounded-xl shadow-lg max-h-36 overflow-y-auto">
                    {homeResults.map((item, idx) => (
                      <button
                        key={`home-res-${idx}`}
                        type="button"
                        onClick={() => {
                          setHomeCoord({ lat: item.lat, lng: item.lng });
                          setHomeAddress(item.name);
                          setHomeResults([]);
                          setMapPickTarget('office');
                        }}
                        className="w-full text-left px-3 py-2 text-xs hover:bg-surface-container-low border-b last:border-b-0 border-outline-variant/20 cursor-pointer"
                      >
                        <span className="font-semibold text-on-surface">{item.name}</span>
                        <span className="block text-[10px] font-mono text-outline">
                          {item.lat.toFixed(4)}, {item.lng.toFixed(4)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setEditingRoute(true);
                  setMapPickTarget('home');
                }}
                className="text-left text-sm text-on-surface font-medium truncate cursor-pointer hover:text-primary"
              >
                {homeAddress || 'Not set — tap to configure with GPS or map'}
              </button>
            )}
          </div>

          {/* Office Hub */}
          <div className="relative flex flex-col gap-1.5 p-2.5 rounded-lg bg-surface-container-low">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-full bg-secondary-fixed text-secondary flex items-center justify-center shrink-0 font-bold text-xs">
                  W
                </div>
                <span className="text-[11px] text-on-surface-variant font-semibold">
                  Office Hub
                  {isValidCoord(officeCoord) && (
                    <span className="font-mono text-secondary ml-1">
                      ({officeCoord.lat.toFixed(4)}, {officeCoord.lng.toFixed(4)})
                    </span>
                  )}
                </span>
              </div>
              {editingRoute && (
                <button
                  type="button"
                  onClick={() => handleUseRealGps('office')}
                  disabled={locatingField === 'office'}
                  className="text-[11px] font-bold text-secondary flex items-center gap-0.5 hover:underline cursor-pointer shrink-0"
                >
                  <span className="material-symbols-outlined text-[14px]">my_location</span>
                  <span>{locatingField === 'office' ? 'Reading GPS...' : 'Use GPS'}</span>
                </button>
              )}
            </div>

            {editingRoute ? (
              <>
                <input
                  type="text"
                  value={officeAddress}
                  onFocus={() => setMapPickTarget('office')}
                  onChange={(e) => handleAddressSearch('office', e.target.value)}
                  placeholder="Search corporate office street/hub or tap map..."
                  className="w-full text-xs font-medium text-on-surface bg-surface-container-lowest px-2.5 py-2 rounded-lg border border-outline-variant/40 outline-none"
                />
                {officeResults.length > 0 && (
                  <div className="absolute top-full left-0 right-0 z-30 mt-1 bg-white border border-outline-variant/40 rounded-xl shadow-lg max-h-36 overflow-y-auto">
                    {officeResults.map((item, idx) => (
                      <button
                        key={`office-res-${idx}`}
                        type="button"
                        onClick={() => {
                          setOfficeCoord({ lat: item.lat, lng: item.lng });
                          setOfficeAddress(item.name);
                          setOfficeResults([]);
                        }}
                        className="w-full text-left px-3 py-2 text-xs hover:bg-surface-container-low border-b last:border-b-0 border-outline-variant/20 cursor-pointer"
                      >
                        <span className="font-semibold text-on-surface">{item.name}</span>
                        <span className="block text-[10px] font-mono text-outline">
                          {item.lat.toFixed(4)}, {item.lng.toFixed(4)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setEditingRoute(true);
                  setMapPickTarget('office');
                }}
                className="text-left text-sm text-on-surface font-medium truncate cursor-pointer hover:text-secondary"
              >
                {officeAddress || 'Not set — tap to configure with search or map'}
              </button>
            )}
          </div>
        </div>

        {/* Interactive Leaflet Map Picker & Real OSM Route Preview */}
        {(editingRoute || mapMarkers.length > 0) && (
          <div className="space-y-1.5 pt-1">
            {editingRoute && (
              <div className="flex items-center justify-between text-[11px]">
                <div className="flex items-center gap-1.5">
                  <span className="text-on-surface-variant font-semibold">Tap map to place:</span>
                  <button
                    type="button"
                    onClick={() => setMapPickTarget('home')}
                    className={`px-2.5 py-0.5 rounded-full font-bold cursor-pointer ${
                      mapPickTarget === 'home'
                        ? 'bg-primary text-on-primary'
                        : 'bg-surface-container-high text-on-surface-variant'
                    }`}
                  >
                    Home (H)
                  </button>
                  <button
                    type="button"
                    onClick={() => setMapPickTarget('office')}
                    className={`px-2.5 py-0.5 rounded-full font-bold cursor-pointer ${
                      mapPickTarget === 'office'
                        ? 'bg-secondary text-on-secondary'
                        : 'bg-surface-container-high text-on-surface-variant'
                    }`}
                  >
                    Office (W)
                  </button>
                </div>
              </div>
            )}

            <SharedRouteMap
              routePolyline={routePath}
              markers={mapMarkers}
              onMapClick={editingRoute ? handleMapClick : undefined}
              heightClass="h-44"
            />
          </div>
        )}
      </div>

      {/* Card 2: Weekly Office Schedule */}
      <div className="bg-surface-container-lowest rounded-xl p-4 shadow-sm border border-outline-variant/25 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-on-surface">Weekly Schedule</h2>
          <span className="text-[11px] text-on-surface-variant font-medium">
            {selectedDays.length} {selectedDays.length === 1 ? 'day' : 'days'} / week
          </span>
        </div>

        <div className="flex items-center justify-between gap-1.5">
          {WEEK_DAYS.map((day) => {
            const active = selectedDays.includes(day.id);
            return (
              <button
                key={day.id}
                type="button"
                title={day.label}
                aria-pressed={active}
                onClick={() => toggleDay(day.id)}
                className={`flex-1 h-11 rounded-lg text-sm font-semibold flex items-center justify-center transition-colors cursor-pointer ${
                  active
                    ? 'bg-primary text-on-primary shadow-sm'
                    : 'bg-surface-container text-on-surface-variant hover:bg-surface-variant'
                }`}
              >
                {day.short}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-2.5 pt-1">
          <label className="bg-surface-container-low px-3 py-2 rounded-lg flex flex-col gap-1">
            <div className="flex items-center justify-between text-on-surface-variant">
              <div className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[16px]">light_mode</span>
                <span className="text-[11px] font-medium">Morning</span>
              </div>
              <span className="text-[10px] font-semibold text-primary">
                {format12HourTime(morningTime)}
              </span>
            </div>
            <input
              type="time"
              value={morningTime}
              onChange={(e) => setMorningTime(e.target.value)}
              className="w-full bg-transparent text-sm font-semibold text-on-surface outline-none"
            />
          </label>

          <label className="bg-surface-container-low px-3 py-2 rounded-lg flex flex-col gap-1">
            <div className="flex items-center justify-between text-on-surface-variant">
              <div className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[16px]">bedtime</span>
                <span className="text-[11px] font-medium">Evening</span>
              </div>
              <span className="text-[10px] font-semibold text-secondary">
                {format12HourTime(eveningTime)}
              </span>
            </div>
            <input
              type="time"
              value={eveningTime}
              onChange={(e) => setEveningTime(e.target.value)}
              className="w-full bg-transparent text-sm font-semibold text-on-surface outline-none"
            />
          </label>
        </div>
      </div>

      {/* Card 3: Transit Mode, Ride Style & Safety Preferences */}
      <div className="bg-surface-container-lowest rounded-xl p-4 shadow-sm border border-outline-variant/25 flex flex-col gap-3">
        <h2 className="text-base font-semibold text-on-surface">Transit Mode &amp; Ride Style</h2>

        <div className="flex flex-col gap-2">
          {[
            {
              id: 'shuttle' as const,
              label: 'Corporate Shuttle (EV)',
              desc: 'Snaps Home & Office to nearest shuttle stops',
              icon: 'directions_bus',
            },
            {
              id: 'carpool' as const,
              label: 'Colleague Carpool',
              desc: 'Prefills carpool matching & ride publishing',
              icon: 'group',
            },
            {
              id: 'multimodal' as const,
              label: 'Multi-Modal Express',
              desc: 'Pairs shuttle corridor with first/last-mile carpool feeder',
              icon: 'commute',
            },
          ].map((mode) => {
            const isSelected = selectedMode === mode.id;
            return (
              <button
                key={mode.id}
                type="button"
                onClick={() => setSelectedMode(mode.id)}
                className={`flex items-center justify-between p-3 rounded-xl cursor-pointer transition-colors text-left ${
                  isSelected
                    ? 'bg-primary/10 border border-primary/30'
                    : 'bg-surface-container-low hover:bg-surface-container border border-transparent'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                      isSelected
                        ? 'bg-primary text-on-primary'
                        : 'bg-secondary-fixed text-secondary'
                    }`}
                  >
                    <span className="material-symbols-outlined text-[20px]">{mode.icon}</span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-sm font-semibold text-on-surface block">
                      {mode.label}
                    </span>
                    <span className="text-[11px] text-on-surface-variant block truncate">
                      {mode.desc}
                    </span>
                  </div>
                </div>
                <div
                  className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${
                    isSelected
                      ? 'bg-primary text-on-primary'
                      : 'bg-surface-container-highest text-transparent'
                  }`}
                >
                  <span className="material-symbols-outlined text-[14px]">check</span>
                </div>
              </button>
            );
          })}

          {(selectedMode === 'carpool' || selectedMode === 'multimodal') && (
            <div className="p-3 rounded-xl bg-surface-container-low flex flex-col gap-1">
              <label
                htmlFor="pref-vehicle"
                className="text-[11px] font-semibold text-on-surface-variant"
              >
                Saved Personal Vehicle (Optional — used when publishing carpool rides)
              </label>
              <input
                id="pref-vehicle"
                type="text"
                value={defaultVehicle}
                onChange={(e) => setDefaultVehicle(e.target.value)}
                placeholder="Enter your real vehicle model & registration plate"
                className="w-full text-xs font-medium text-on-surface bg-surface-container-lowest px-2.5 py-2 rounded-lg border border-outline-variant/40 outline-none"
              />
            </div>
          )}

          {/* Proximity Alerts Toggle + Radius Selector */}
          <div className="p-3 rounded-xl bg-surface-container-low mt-1 flex flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-surface-container flex items-center justify-center text-secondary shrink-0">
                  <span className="material-symbols-outlined text-[20px]">
                    notifications_active
                  </span>
                </div>
                <div>
                  <span className="text-sm font-semibold text-on-surface block">
                    Proximity Alerts
                  </span>
                  <span className="text-[11px] text-on-surface-variant block">
                    Live GPS arrival alert when your ride approaches pickup
                  </span>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={proximityAlerts}
                onClick={() => setProximityAlerts(!proximityAlerts)}
                className={`w-12 h-7 rounded-full relative transition-colors cursor-pointer shrink-0 ${
                  proximityAlerts ? 'bg-primary' : 'bg-surface-container-highest'
                }`}
              >
                <span
                  className={`block w-5 h-5 bg-surface-container-lowest rounded-full shadow-sm transform transition-transform ${
                    proximityAlerts ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {proximityAlerts && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-outline-variant/20">
                <span className="text-[11px] font-semibold text-on-surface-variant">
                  Alert distance:
                </span>
                <div className="flex items-center gap-1.5">
                  {PROXIMITY_RADIUS_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setProximityRadiusM(opt.value)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-bold cursor-pointer transition-colors ${
                        proximityRadiusM === opt.value
                          ? 'bg-primary text-on-primary'
                          : 'bg-surface-container-highest text-on-surface-variant'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Women-Only Safety Filter (Synced with safety.safety_preferences.women_only) */}
          <div className="flex items-center justify-between p-3 rounded-xl bg-surface-container-low">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-surface-container flex items-center justify-center text-primary shrink-0">
                <span className="material-symbols-outlined text-[20px]">verified_user</span>
              </div>
              <div>
                <span className="text-sm font-semibold text-on-surface block">
                  Women-Only Carpool Match
                </span>
                <span className="text-[11px] text-on-surface-variant block">
                  Default safety filter for carpool requests &amp; offers
                </span>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={womenOnly}
              disabled={safetyPreference.busy || !safetyPreference.data || (!safetyPreference.data.eligible && !womenOnly)}
              onClick={() => setWomenOnly(!womenOnly)}
              className={`w-12 h-7 rounded-full relative transition-colors cursor-pointer shrink-0 ${
                womenOnly ? 'bg-primary' : 'bg-surface-container-highest'
              }`}
            >
              <span
                className={`block w-5 h-5 bg-surface-container-lowest rounded-full shadow-sm transform transition-transform ${
                  womenOnly ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>
      </div>

      {safetyPreference.feedback}
      {/* Save Action */}
      <div className="pt-1">
        <button
          type="button"
          disabled={saving || safetyPreference.busy || !safetyPreference.data}
          onClick={handleSave}
          className="w-full h-12 bg-primary hover:bg-primary-container text-on-primary rounded-full text-sm font-semibold flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer disabled:opacity-60"
        >
          <span className="material-symbols-outlined text-[20px]">check_circle</span>
          <span>{saving ? 'Saving Preferences...' : 'Save Preferences'}</span>
        </button>

        {toastMessage && (
          <div
            className={`mt-3 w-full px-4 py-2.5 rounded-xl flex items-center gap-2 text-xs font-medium shadow-md ${
              toastMessage.isError
                ? 'bg-error-container text-on-error-container'
                : 'bg-inverse-surface text-inverse-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[18px]">
              {toastMessage.isError ? 'error' : 'task_alt'}
            </span>
            <span>{toastMessage.text}</span>
          </div>
        )}
      </div>
    </div>
  );
};
