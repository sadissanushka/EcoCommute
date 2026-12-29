import React, { useState, useEffect, useMemo } from 'react';
import { getCachedUser, routingApi } from '../api/client';
import { User } from '../types';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import { RideCarbonSplitCard, PowertrainType } from '../components/RideCarbonSplitCard';
import {
  acquireCurrentGpsPosition,
  reverseGeocodeName,
  searchRealPlaces,
  PlaceOption,
} from '../utils/geolocation';
import {
  isValidCoord,
  resolveActiveCommutePlan,
  to24HourTime,
} from '../utils/commutePreferences';

interface PublishRideModalProps {
  isOpen: boolean;
  user?: User | null;
  onClose: () => void;
  onPublished?: (data: any) => void;
}

export const PublishRideModal: React.FC<PublishRideModalProps> = ({
  isOpen,
  user,
  onClose,
  onPublished,
}) => {
  const activeUser = user ?? getCachedUser();
  const commutePlan = useMemo(
    () => resolveActiveCommutePlan(activeUser?.preferences),
    [activeUser?.preferences]
  );
  const [originQuery, setOriginQuery] = useState('');
  const [originCoord, setOriginCoord] = useState<{ lat: number; lng: number } | null>(null);
  const [originResults, setOriginResults] = useState<PlaceOption[]>([]);

  const [destQuery, setDestQuery] = useState('');
  const [destCoord, setDestCoord] = useState<{ lat: number; lng: number } | null>(null);
  const [destResults, setDestResults] = useState<PlaceOption[]>([]);

  const [mapPickTarget, setMapPickTarget] = useState<'origin' | 'destination'>('destination');
  const [routePath, setRoutePath] = useState<MapCoordinate[]>([]);
  const [routeDistanceKm, setRouteDistanceKm] = useState<number | null>(null);

  const [departureDate, setDepartureDate] = useState(() => commutePlan.nextDateIso);
  const [departureTime, setDepartureTime] = useState(() => commutePlan.targetTime24);
  const [availableSeats, setAvailableSeats] = useState(3);
  const [fuelType, setFuelType] = useState<PowertrainType>('HYBRID');
  const [vehicle, setVehicle] = useState(() => activeUser?.preferences?.defaultVehicle || '');
  const [womenOnly, setWomenOnly] = useState(() => commutePlan.womenOnly);

  const [locatingField, setLocatingField] = useState<'origin' | 'destination' | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const applySavedCommuteDirection = (dir: 'to_office' | 'to_home') => {
    const prefs = activeUser?.preferences;
    const hCoord = isValidCoord(prefs?.homeCoord) ? prefs!.homeCoord! : null;
    const hName = prefs?.homeAddress || '';
    const wCoord = isValidCoord(prefs?.officeCoord) ? prefs!.officeCoord! : null;
    const wName = prefs?.officeAddress || prefs?.workHub || '';

    if (dir === 'to_office') {
      if (hCoord || hName) {
        setOriginCoord(hCoord);
        setOriginQuery(hName);
      }
      if (wCoord || wName) {
        setDestCoord(wCoord);
        setDestQuery(wName);
      }
      setDepartureTime(to24HourTime(prefs?.morningTime, '08:00'));
    } else {
      if (wCoord || wName) {
        setOriginCoord(wCoord);
        setOriginQuery(wName);
      }
      if (hCoord || hName) {
        setDestCoord(hCoord);
        setDestQuery(hName);
      }
      setDepartureTime(to24HourTime(prefs?.eveningTime, '17:30'));
    }
    setOriginResults([]);
    setDestResults([]);
  };

  // Automatically acquire the user's actual live GPS location for Pickup & prefill saved destination/schedule when modal opens
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);

    setDepartureDate(commutePlan.nextDateIso);
    setDepartureTime(commutePlan.targetTime24);
    setWomenOnly(commutePlan.womenOnly);
    if (activeUser?.preferences?.defaultVehicle && !vehicle) {
      setVehicle(activeUser.preferences.defaultVehicle);
    }
    if (!destCoord && commutePlan.destinationCoord) {
      setDestCoord(commutePlan.destinationCoord);
      setDestQuery(commutePlan.destinationName);
    }

    if (!originCoord) {
      setLocatingField('origin');
      acquireCurrentGpsPosition(10000)
        .then(async (fix) => {
          setOriginCoord({ lat: fix.lat, lng: fix.lng });
          const label = await reverseGeocodeName(fix.lat, fix.lng);
          setOriginQuery(label);
        })
        .catch(() => {
          if (commutePlan.originCoord) {
            setOriginCoord(commutePlan.originCoord);
            setOriginQuery(commutePlan.originName);
          }
        })
        .finally(() => setLocatingField(null));
    }

    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Compute real OSM street route whenever both real coordinates are set
  useEffect(() => {
    if (!isOpen || !originCoord || !destCoord) {
      setRoutePath([]);
      setRouteDistanceKm(null);
      return;
    }
    let cancelled = false;
    routingApi
      .computeRoute({ origin: originCoord, destination: destCoord, algorithm: 'astar' })
      .then((res) => {
        if (!cancelled && res.path?.length >= 2) {
          setRoutePath(res.path);
          setRouteDistanceKm(Number((res.distanceM / 1000).toFixed(1)));
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isOpen, originCoord, destCoord]);

  const handleUseRealGps = async (target: 'origin' | 'destination') => {
    try {
      setErrorMsg(null);
      setLocatingField(target);
      const fix = await acquireCurrentGpsPosition(12000);
      const label = await reverseGeocodeName(fix.lat, fix.lng);
      if (target === 'origin') {
        setOriginCoord({ lat: fix.lat, lng: fix.lng });
        setOriginQuery(label);
        setOriginResults([]);
      } else {
        setDestCoord({ lat: fix.lat, lng: fix.lng });
        setDestQuery(label);
        setDestResults([]);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to acquire real GPS position.');
    } finally {
      setLocatingField(null);
    }
  };

  const handleSearchInput = async (target: 'origin' | 'destination', value: string) => {
    if (target === 'origin') {
      setOriginQuery(value);
      setOriginCoord(null);
      const found = await searchRealPlaces(value);
      setOriginResults(found);
    } else {
      setDestQuery(value);
      setDestCoord(null);
      const found = await searchRealPlaces(value);
      setDestResults(found);
    }
  };

  const handleMapClick = async (coord: MapCoordinate) => {
    setErrorMsg(null);
    const label = await reverseGeocodeName(coord.lat, coord.lng);
    if (mapPickTarget === 'origin') {
      setOriginCoord(coord);
      setOriginQuery(label);
      setOriginResults([]);
      setMapPickTarget('destination');
    } else {
      setDestCoord(coord);
      setDestQuery(label);
      setDestResults([]);
    }
  };

  const handleSwap = () => {
    const tempQ = originQuery;
    const tempC = originCoord;
    setOriginQuery(destQuery);
    setOriginCoord(destCoord);
    setDestQuery(tempQ);
    setDestCoord(tempC);
  };

  const markers: SharedMapMarker[] = useMemo(() => {
    const list: SharedMapMarker[] = [];
    if (originCoord) {
      list.push({
        lat: originCoord.lat,
        lng: originCoord.lng,
        label: 'A',
        title: `Pickup: ${originQuery || `${originCoord.lat.toFixed(4)}, ${originCoord.lng.toFixed(4)}`}`,
        color: '#0d631b',
      });
    }
    if (destCoord) {
      list.push({
        lat: destCoord.lat,
        lng: destCoord.lng,
        label: 'B',
        title: `Destination: ${destQuery || `${destCoord.lat.toFixed(4)}, ${destCoord.lng.toFixed(4)}`}`,
        color: '#ba1a1a',
      });
    }
    return list;
  }, [originCoord, destCoord, originQuery, destQuery]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    let finalOrigin = originCoord;
    let finalOriginName = originQuery.trim();
    if (!finalOrigin && finalOriginName) {
      const searched = await searchRealPlaces(finalOriginName);
      if (searched.length > 0) {
        finalOrigin = { lat: searched[0].lat, lng: searched[0].lng };
        finalOriginName = searched[0].name;
        setOriginCoord(finalOrigin);
      }
    }

    let finalDest = destCoord;
    let finalDestName = destQuery.trim();
    if (!finalDest && finalDestName) {
      const searched = await searchRealPlaces(finalDestName);
      if (searched.length > 0) {
        finalDest = { lat: searched[0].lat, lng: searched[0].lng };
        finalDestName = searched[0].name;
        setDestCoord(finalDest);
      }
    }

    if (!finalOrigin) {
      setErrorMsg('Please set your Pickup location using "My GPS", searching an address, or tapping the map.');
      return;
    }
    if (!finalDest) {
      setErrorMsg('Please set your Destination by searching a street/office or tapping directly on the map.');
      return;
    }
    if (
      Math.hypot(finalOrigin.lat - finalDest.lat, finalOrigin.lng - finalDest.lng) < 0.0005
    ) {
      setErrorMsg('Pickup and destination must be at different coordinates.');
      return;
    }
    if (!vehicle.trim()) {
      setErrorMsg('Please enter your real vehicle model and plate number.');
      return;
    }

    const cachedUser = getCachedUser();
    if (!cachedUser?.id) {
      setErrorMsg('Your session has expired. Please sign in again.');
      return;
    }

    try {
      setSubmitting(true);
      const res = await routingApi.publishRide({
        type: 'offer',
        userId: String(cachedUser.id),
        userName: cachedUser.fullName,
        originName: finalOriginName || `${finalOrigin.lat.toFixed(4)}, ${finalOrigin.lng.toFixed(4)}`,
        destinationName: finalDestName || `${finalDest.lat.toFixed(4)}, ${finalDest.lng.toFixed(4)}`,
        origin: finalOrigin,
        destination: finalDest,
        timeWindowStart: `${departureDate} ${departureTime}`,
        womenOnly,
        seats: availableSeats,
        vehicle: vehicle.trim(),
      });

      window.dispatchEvent(new CustomEvent('ecocommute:rides-updated', { detail: res?.data }));
      setSuccessMsg('Ride offer published with real GPS coordinates & OSM road route!');
      if (onPublished) {
        onPublished({
          id: res?.data?.id,
          tripId: res?.data?.tripId,
          origin: finalOriginName,
          destination: finalDestName,
          departureDate,
          departureTime,
          availableSeats,
          womenOnly,
        });
      }
      setTimeout(() => {
        setSuccessMsg(null);
        onClose();
      }, 650);
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to publish ride offer.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="publish-ride-title"
      className="fixed inset-0 z-[100] flex items-center justify-center p-3 bg-black/60 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-surface-container-lowest border border-outline-variant/40 rounded-2xl shadow-xl overflow-hidden my-auto max-h-[92vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-outline-variant/20 shrink-0">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-primary text-[22px]">directions_car</span>
            <h2 id="publish-ride-title" className="text-base font-bold text-on-surface">
              Publish A Carpool Ride
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close publish ride dialog"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-surface-container-low flex items-center justify-center text-on-surface-variant hover:text-on-surface cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-3.5 overflow-y-auto">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-error-container text-on-error-container text-xs font-semibold">
              {errorMsg}
            </div>
          )}
          {successMsg && (
            <div className="p-3 rounded-xl bg-primary/10 text-primary border border-primary/20 text-xs font-semibold">
              {successMsg}
            </div>
          )}

          {/* Origin & Destination with Real GPS + Address Search */}
          <div className="space-y-2.5 p-3.5 bg-surface-container-low rounded-xl">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-bold uppercase tracking-wider text-primary">
                Real GPS / Map Route
              </span>
              <div className="flex items-center gap-1.5">
                {(commutePlan.hasHome || commutePlan.hasOffice) && (
                  <>
                    <button
                      type="button"
                      onClick={() => applySavedCommuteDirection('to_office')}
                      className="px-2 py-0.5 rounded-full bg-primary/10 text-primary text-[10px] font-bold hover:bg-primary/20 cursor-pointer"
                    >
                      Home→Office
                    </button>
                    <button
                      type="button"
                      onClick={() => applySavedCommuteDirection('to_home')}
                      className="px-2 py-0.5 rounded-full bg-secondary/10 text-secondary text-[10px] font-bold hover:bg-secondary/20 cursor-pointer"
                    >
                      Office→Home
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleSwap}
                  className="text-xs text-secondary font-semibold hover:underline cursor-pointer"
                >
                  Swap A ↔ B
                </button>
              </div>
            </div>

            {/* Pickup Origin */}
            <div className="relative flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <label htmlFor="pub-origin" className="text-[11px] font-semibold text-on-surface-variant">
                  Pickup Origin (A){' '}
                  {originCoord && (
                    <span className="font-mono text-primary">
                      · {originCoord.lat.toFixed(4)}, {originCoord.lng.toFixed(4)}
                    </span>
                  )}
                </label>
                <button
                  type="button"
                  onClick={() => handleUseRealGps('origin')}
                  disabled={locatingField === 'origin'}
                  className="text-[11px] font-bold text-primary flex items-center gap-0.5 hover:underline cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">my_location</span>
                  <span>{locatingField === 'origin' ? 'Reading GPS...' : 'Use My GPS'}</span>
                </button>
              </div>
              <input
                id="pub-origin"
                type="text"
                value={originQuery}
                onChange={(e) => handleSearchInput('origin', e.target.value)}
                placeholder="Tap 'Use My GPS', type street/area, or tap map..."
                className="px-3 py-2 bg-surface-container-lowest border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-medium"
              />
              {originResults.length > 0 && (
                <div className="absolute top-full left-0 right-0 z-30 mt-1 bg-white border border-outline-variant/40 rounded-xl shadow-lg max-h-36 overflow-y-auto">
                  {originResults.map((item, idx) => (
                    <button
                      key={`orig-${idx}`}
                      type="button"
                      onClick={() => {
                        setOriginCoord({ lat: item.lat, lng: item.lng });
                        setOriginQuery(item.name);
                        setOriginResults([]);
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
            </div>

            {/* Destination */}
            <div className="relative flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <label htmlFor="pub-dest" className="text-[11px] font-semibold text-on-surface-variant">
                  Destination (B){' '}
                  {destCoord && (
                    <span className="font-mono text-error">
                      · {destCoord.lat.toFixed(4)}, {destCoord.lng.toFixed(4)}
                    </span>
                  )}
                </label>
                <button
                  type="button"
                  onClick={() => handleUseRealGps('destination')}
                  disabled={locatingField === 'destination'}
                  className="text-[11px] font-bold text-secondary flex items-center gap-0.5 hover:underline cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">my_location</span>
                  <span>{locatingField === 'destination' ? 'Reading GPS...' : 'Use GPS'}</span>
                </button>
              </div>
              <input
                id="pub-dest"
                type="text"
                value={destQuery}
                onChange={(e) => handleSearchInput('destination', e.target.value)}
                placeholder="Search destination street/office or tap map below..."
                className="px-3 py-2 bg-surface-container-lowest border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-medium"
              />
              {destResults.length > 0 && (
                <div className="absolute top-full left-0 right-0 z-30 mt-1 bg-white border border-outline-variant/40 rounded-xl shadow-lg max-h-36 overflow-y-auto">
                  {destResults.map((item, idx) => (
                    <button
                      key={`dest-${idx}`}
                      type="button"
                      onClick={() => {
                        setDestCoord({ lat: item.lat, lng: item.lng });
                        setDestQuery(item.name);
                        setDestResults([]);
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
            </div>
          </div>

          {/* Interactive Map Pin Picker & Real Road Route Preview */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-1.5">
                <span className="text-on-surface-variant font-semibold">Tap map to place:</span>
                <button
                  type="button"
                  onClick={() => setMapPickTarget('origin')}
                  className={`px-2 py-0.5 rounded-full font-bold cursor-pointer ${
                    mapPickTarget === 'origin'
                      ? 'bg-primary text-on-primary'
                      : 'bg-surface-container-high text-on-surface-variant'
                  }`}
                >
                  Pickup (A)
                </button>
                <button
                  type="button"
                  onClick={() => setMapPickTarget('destination')}
                  className={`px-2 py-0.5 rounded-full font-bold cursor-pointer ${
                    mapPickTarget === 'destination'
                      ? 'bg-error text-on-error'
                      : 'bg-surface-container-high text-on-surface-variant'
                  }`}
                >
                  Destination (B)
                </button>
              </div>
              {routeDistanceKm !== null && (
                <span className="font-bold text-primary">{routeDistanceKm} km road route</span>
              )}
            </div>

            <SharedRouteMap
              routePolyline={routePath}
              markers={markers}
              onMapClick={handleMapClick}
              heightClass="h-44"
            />
          </div>

          {/* Date, Time & Seats */}
          <div className="grid grid-cols-3 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="pub-date" className="text-xs font-semibold text-on-surface">
                Date
              </label>
              <input
                id="pub-date"
                type="date"
                required
                value={departureDate}
                onChange={(e) => setDepartureDate(e.target.value)}
                className="px-2.5 py-2 bg-surface-container-low border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-medium"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="pub-time" className="text-xs font-semibold text-on-surface">
                Departure
              </label>
              <input
                id="pub-time"
                type="time"
                required
                value={departureTime}
                onChange={(e) => setDepartureTime(e.target.value)}
                className="px-2.5 py-2 bg-surface-container-low border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-medium"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="pub-seats" className="text-xs font-semibold text-on-surface">
                Seats
              </label>
              <select
                id="pub-seats"
                value={availableSeats}
                onChange={(e) => setAvailableSeats(Number(e.target.value))}
                className="px-2.5 py-2 bg-surface-container-low border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-semibold"
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>
                    {n} {n === 1 ? 'Seat' : 'Seats'}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Vehicle & Women-Only Filter */}
          <div className="p-3.5 bg-surface-container-low rounded-xl space-y-2.5">
            <div className="flex flex-col gap-1">
              <label htmlFor="pub-vehicle" className="text-xs font-semibold text-on-surface">
                Your Vehicle Model &amp; Registration Plate
              </label>
              <input
                id="pub-vehicle"
                type="text"
                required
                value={vehicle}
                onChange={(e) => setVehicle(e.target.value)}
                placeholder="Enter vehicle model & plate number"
                className="px-3 py-2 bg-surface-container-lowest border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface"
              />
            </div>

            <label className="flex items-center gap-2 cursor-pointer pt-2 border-t border-outline-variant/20">
              <input
                type="checkbox"
                checked={womenOnly}
                onChange={(e) => setWomenOnly(e.target.checked)}
                className="w-4 h-4 accent-primary rounded cursor-pointer"
              />
              <span className="text-xs font-medium text-on-surface">
                Women-Only Commute Match
              </span>
            </label>
          </div>

          <RideCarbonSplitCard
            distanceKm={routeDistanceKm}
            seats={availableSeats}
            fuelType={fuelType}
            onChangeFuelType={setFuelType}
          />

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2.5 bg-primary hover:bg-primary-container text-on-primary text-xs font-bold rounded-xl shadow-sm transition cursor-pointer disabled:opacity-60"
            >
              {submitting ? 'Publishing...' : 'Publish Offer'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
