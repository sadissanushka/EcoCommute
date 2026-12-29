import React, { useState, useEffect, useMemo, useRef } from 'react';
import { bookingApi, routingApi, safetyApi } from '../api/client';
import { ShuttleTrip, WaitlistEntry } from '../types';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import { acquireCurrentGpsPosition, haversineMeters } from '../utils/geolocation';

interface BookRideProps {
  onSelectTrip: (tripId: number, partySize: number) => void;
  onNavigateHome: () => void;
  onNavigateToBookings?: () => void;
  onNavigateToCarpool?: () => void;
}

const CORRIDOR_CHIPS: { label: string; icon: string; pickup?: string; destination?: string }[] = [
  { label: 'All Routes', icon: 'directions_bus' },
  { label: 'Colombo Fort', icon: 'apartment', destination: 'Colombo Fort' },
  { label: 'Kaduwela', icon: 'route', pickup: 'Kaduwela' },
  { label: 'Malabe', icon: 'hub', pickup: 'Malabe' },
  { label: 'Battaramulla', icon: 'location_city', pickup: 'Battaramulla' },
  { label: 'Moratuwa', icon: 'directions_transit', pickup: 'Moratuwa' },
];

export const BookRide: React.FC<BookRideProps> = ({
  onSelectTrip,
  onNavigateToBookings,
  onNavigateToCarpool,
}) => {
  const [trips, setTrips] = useState<ShuttleTrip[]>([]);
  const [allKnownStops, setAllKnownStops] = useState<{ name: string; lat: number; lng: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [routeLoading, setRouteLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [pickup, setPickup] = useState('');
  const [destination, setDestination] = useState('');
  const [travelDate, setTravelDate] = useState('');
  const [partySize, setPartySize] = useState<number>(1);
  const [searchCollapsed, setSearchCollapsed] = useState(false);

  const [selectedTripIndex, setSelectedTripIndex] = useState(0);
  const [activeRoutePath, setActiveRoutePath] = useState<MapCoordinate[]>([]);
  const routeCacheRef = useRef<Map<string, MapCoordinate[]>>(new Map());

  // Waitlist state
  const [joiningWaitlistTripId, setJoiningWaitlistTripId] = useState<number | null>(null);
  const [waitlistSuccess, setWaitlistSuccess] = useState<WaitlistEntry | null>(null);
  const [locatingStop, setLocatingStop] = useState(false);
  const [myRealGps, setMyRealGps] = useState<{ lat: number; lng: number; accuracy: number } | null>(null);

  const selectedTrip: ShuttleTrip | null = trips[selectedTripIndex] || trips[0] || null;

  const extractValidStops = (trip: ShuttleTrip | null): { name: string; lat: number; lng: number }[] => {
    if (!trip || !Array.isArray(trip.stops)) return [];
    return trip.stops
      .filter((s: any) => Number.isFinite(Number(s?.lat)) && Number.isFinite(Number(s?.lng)))
      .map((s: any, idx: number) => ({
        name: String(s.name || s.stopName || `Stop ${idx + 1}`),
        lat: Number(s.lat),
        lng: Number(s.lng),
      }));
  };

  // Initial load: retrieve real scheduled shuttle trips from the backend
  const fetchTrips = async (filters?: {
    origin?: string;
    destination?: string;
    date?: string;
    seatsNeeded?: number;
  }) => {
    try {
      setLoading(true);
      setSearchError(null);
      const results = await bookingApi.getTrips(filters);
      setTrips(results);
      setSelectedTripIndex(0);

      // Collect unique stops across loaded routes for GPS nearest-stop snapping
      if (!filters || (!filters.origin && !filters.destination)) {
        const stopMap = new Map<string, { name: string; lat: number; lng: number }>();
        for (const t of results) {
          for (const st of extractValidStops(t)) {
            if (!stopMap.has(st.name)) stopMap.set(st.name, st);
          }
        }
        if (stopMap.size > 0) {
          setAllKnownStops(Array.from(stopMap.values()));
        }
      }
    } catch (error) {
      setTrips([]);
      setSearchError(
        error instanceof Error ? error.message : 'Unable to load shuttle trips.'
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchTrips();
    acquireCurrentGpsPosition(8000)
      .then((fix) => setMyRealGps({ lat: fix.lat, lng: fix.lng, accuracy: fix.accuracyM }))
      .catch(() => {});
  }, []);

  // Load real OSM road-network path for the currently selected shuttle trip
  useEffect(() => {
    if (!selectedTrip) {
      setActiveRoutePath([]);
      return;
    }

    const cacheKey = `route-${selectedTrip.routeId || selectedTrip.id}`;
    const cached = routeCacheRef.current.get(cacheKey);
    if (cached && cached.length >= 2) {
      setActiveRoutePath(cached);
      return;
    }

    let cancelled = false;
    const stops = extractValidStops(selectedTrip);

    async function loadRealShuttlePath() {
      setRouteLoading(true);
      try {
        // 1. Prefer high-resolution OSM road path computed across all ordered shuttle stops via Module 1 /route
        if (stops.length >= 2) {
          const originPt = { lat: stops[0].lat, lng: stops[0].lng };
          const destPt = { lat: stops[stops.length - 1].lat, lng: stops[stops.length - 1].lng };
          const waypoints = stops.slice(1, -1).map((s) => ({ lat: s.lat, lng: s.lng }));

          const routeRes = await routingApi
            .computeRoute({
              origin: originPt,
              destination: destPt,
              waypoints,
              algorithm: 'astar',
              mode: 'distance',
            })
            .catch(() => null);

          if (!cancelled && routeRes?.path && routeRes.path.length >= 2) {
            routeCacheRef.current.set(cacheKey, routeRes.path);
            setActiveRoutePath(routeRes.path);
            return;
          }
        }

        // 2. Fallback to PostGIS safety.route_boundaries corridor
        const corridor = await safetyApi.getCorridor(selectedTrip!.id).catch(() => []);
        if (!cancelled && corridor.length >= 2) {
          routeCacheRef.current.set(cacheKey, corridor);
          setActiveRoutePath(corridor);
          return;
        }

        // 3. Final fallback to ordered stop coordinates
        if (!cancelled && stops.length >= 2) {
          const stopCoords = stops.map((s) => ({ lat: s.lat, lng: s.lng }));
          setActiveRoutePath(stopCoords);
        }
      } finally {
        if (!cancelled) setRouteLoading(false);
      }
    }

    loadRealShuttlePath();
    return () => {
      cancelled = true;
    };
  }, [selectedTrip?.id, selectedTrip?.routeId]);

  const handleSearch = async () => {
    if (
      pickup.trim() &&
      destination.trim() &&
      pickup.trim().toLowerCase() === destination.trim().toLowerCase()
    ) {
      setSearchError('Pickup and destination cannot be the same stop.');
      return;
    }

    setWaitlistSuccess(null);
    await fetchTrips({
      origin: pickup.trim() || undefined,
      destination: destination.trim() || undefined,
      date: travelDate || undefined,
      seatsNeeded: partySize,
    });
  };

  const handleQuickChip = async (chip: (typeof CORRIDOR_CHIPS)[number]) => {
    const nextPickup = chip.pickup || '';
    const nextDest = chip.destination || '';
    setPickup(nextPickup);
    setDestination(nextDest);
    setWaitlistSuccess(null);
    await fetchTrips({
      origin: nextPickup || undefined,
      destination: nextDest || undefined,
      date: travelDate || undefined,
      seatsNeeded: partySize,
    });
  };

  const handleSnapNearestStop = async () => {
    try {
      setLocatingStop(true);
      setSearchError(null);
      const fix = await acquireCurrentGpsPosition(10000);
      setMyRealGps({ lat: fix.lat, lng: fix.lng, accuracy: fix.accuracyM });
      if (allKnownStops.length > 0) {
        let nearest = allKnownStops[0];
        let minDist = Infinity;
        for (const s of allKnownStops) {
          const d = haversineMeters(fix, s);
          if (d < minDist) {
            minDist = d;
            nearest = s;
          }
        }
        if (nearest) {
          setPickup(nearest.name);
        }
      }
    } catch (err: any) {
      setSearchError(err?.message || 'Unable to acquire real GPS location.');
    } finally {
      setLocatingStop(false);
    }
  };

  const handleJoinWaitlist = async (tripId: number) => {
    try {
      setJoiningWaitlistTripId(tripId);
      setSearchError(null);
      const entry = await bookingApi.joinWaitlist(tripId, partySize);
      setWaitlistSuccess(entry);
    } catch (err: any) {
      setSearchError(err.message || 'Failed to join waitlist.');
    } finally {
      setJoiningWaitlistTripId(null);
    }
  };

  const selectedStops = useMemo(() => extractValidStops(selectedTrip), [selectedTrip]);

  const mapMarkers: SharedMapMarker[] = useMemo(() => {
    return selectedStops.map((s, idx) => ({
      lat: s.lat,
      lng: s.lng,
      label: String(idx + 1),
      title: `Stop ${idx + 1}: ${s.name}`,
      color:
        idx === 0
          ? '#0d631b'
          : idx === selectedStops.length - 1
            ? '#ba1a1a'
            : '#005db7',
    }));
  }, [selectedStops]);

  const mapPadding = useMemo(
    () => ({
      topLeft: [24, searchCollapsed ? 80 : 225] as [number, number],
      bottomRight: [24, 250] as [number, number],
    }),
    [searchCollapsed]
  );

  return (
    <div className="relative w-full h-[calc(100vh-64px)] overflow-hidden font-sans bg-surface">
      {/* Real Interactive Leaflet Map Showing Exact OSM Road Path of Selected Shuttle */}
      <div className="absolute inset-0 z-0">
        <SharedRouteMap
          routePolyline={activeRoutePath}
          markers={mapMarkers}
          liveLocation={myRealGps}
          liveLabel={myRealGps ? `Your GPS (±${myRealGps.accuracy}m)` : undefined}
          fitBoundsPadding={mapPadding}
          heightClass="h-full"
          roundedClass="rounded-none"
        />
      </div>

      {/* Top Section: Search Panel with Party Size & Real Corridor Stops */}
      <div className="relative z-20 px-4 pt-2.5 flex flex-col gap-2 max-w-md mx-auto pointer-events-none">
        <div className="bg-surface/95 backdrop-blur-xl rounded-2xl shadow-xl p-3 flex flex-col gap-2 border border-outline-variant/40 pointer-events-auto">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <span className="material-symbols-outlined text-primary text-[18px]">route</span>
              <span className="text-xs font-bold text-on-surface">
                {selectedTrip
                  ? `${selectedTrip.routeName} (${selectedStops.length} stops)`
                  : 'Search Corporate Shuttles'}
              </span>
              {routeLoading && (
                <span className="text-[10px] text-primary font-semibold animate-pulse">
                  · loading road path
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {onNavigateToCarpool && (
                <button
                  type="button"
                  onClick={onNavigateToCarpool}
                  className="text-[11px] font-bold text-secondary bg-secondary/10 px-2.5 py-1 rounded-full hover:bg-secondary/20 transition-colors cursor-pointer flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-[13px]">diversity_3</span>
                  <span>Carpool Match</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setSearchCollapsed((v) => !v)}
                className="w-7 h-7 rounded-full bg-surface-container-high flex items-center justify-center text-on-surface-variant hover:text-on-surface cursor-pointer"
                title={searchCollapsed ? 'Expand search filters' : 'Collapse search to inspect map'}
              >
                <span className="material-symbols-outlined text-[18px]">
                  {searchCollapsed ? 'expand_more' : 'expand_less'}
                </span>
              </button>
            </div>
          </div>

          {!searchCollapsed && (
            <>
              <div className="bg-surface-container-low rounded-xl p-2 flex flex-col gap-1 border border-outline-variant/30">
                {/* Pickup */}
                <div className="relative flex items-center">
                  <div className="w-6 flex justify-center items-center">
                    <div className="w-2.5 h-2.5 rounded-full bg-primary ring-4 ring-primary/20"></div>
                  </div>
                  <input
                    type="text"
                    value={pickup}
                    onChange={(e) => setPickup(e.target.value)}
                    placeholder="Pickup stop (e.g. Kaduwela, Malabe, Moratuwa)"
                    className="w-full bg-transparent pl-2 pr-8 py-1 text-xs font-semibold text-on-surface outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleSnapNearestStop}
                    title="Snap to nearest shuttle stop"
                    className="absolute right-1.5 p-1 rounded-full hover:bg-primary/10 text-primary cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[17px]">
                      {locatingStop ? 'sync' : 'my_location'}
                    </span>
                  </button>
                </div>

                {/* Divider */}
                <div className="flex items-center pl-3">
                  <div className="w-px h-2 bg-outline-variant"></div>
                  <div className="flex-1 ml-4 h-px bg-outline-variant/20"></div>
                </div>

                {/* Drop-off */}
                <div className="relative flex items-center">
                  <div className="w-6 flex justify-center items-center">
                    <div className="w-2.5 h-2.5 rounded-full bg-error ring-4 ring-error/15"></div>
                  </div>
                  <input
                    type="text"
                    value={destination}
                    onChange={(e) => setDestination(e.target.value)}
                    placeholder="Destination (e.g. Colombo Fort, Rajagiriya)"
                    className="w-full bg-transparent pl-2 pr-8 py-1 text-xs font-semibold text-on-surface outline-none"
                  />
                  {(pickup || destination || travelDate) && (
                    <button
                      type="button"
                      onClick={() => {
                        setPickup('');
                        setDestination('');
                        setTravelDate('');
                        fetchTrips({ seatsNeeded: partySize });
                      }}
                      title="Clear filters"
                      className="absolute right-1.5 p-1 rounded-full hover:bg-surface-container-highest text-on-surface-variant cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]">close</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Travel Date & Party Size Row */}
              <div className="grid grid-cols-2 gap-2">
                <div className="flex items-center gap-1.5 px-2.5 py-1.5 bg-surface-container-lowest rounded-xl border border-outline-variant/30">
                  <span className="material-symbols-outlined text-primary text-[16px]">
                    calendar_month
                  </span>
                  <input
                    type="date"
                    value={travelDate}
                    onChange={(e) => setTravelDate(e.target.value)}
                    className="w-full bg-transparent text-xs font-semibold text-on-surface outline-none"
                  />
                </div>

                <div className="flex items-center gap-1.5 px-2.5 py-1.5 bg-surface-container-lowest rounded-xl border border-outline-variant/30">
                  <span className="material-symbols-outlined text-primary text-[16px]">
                    group
                  </span>
                  <div className="flex items-center justify-between w-full">
                    <span className="text-xs font-bold text-on-surface">Riders:</span>
                    <select
                      value={partySize}
                      onChange={(e) => setPartySize(parseInt(e.target.value, 10))}
                      aria-label="Number of riders"
                      className="bg-transparent text-xs font-bold text-primary outline-none cursor-pointer"
                    >
                      {[1, 2, 3, 4, 5, 6].map((num) => (
                        <option key={num} value={num}>
                          {num} {num === 1 ? 'person' : 'people'}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {/* Search Button */}
              <button
                type="button"
                onClick={handleSearch}
                disabled={loading}
                className="w-full bg-primary text-on-primary rounded-xl py-2 text-xs font-bold shadow-md hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed transition-all cursor-pointer"
              >
                {loading ? 'SEARCHING...' : `SEARCH SHUTTLES (FOR ${partySize})`}
              </button>

              {/* Real Shuttle Stop Corridor Chips */}
              <div className="flex gap-1.5 overflow-x-auto pt-0.5 no-scrollbar">
                {CORRIDOR_CHIPS.map((chip) => {
                  const isActive =
                    (chip.pickup || '') === pickup && (chip.destination || '') === destination;
                  return (
                    <button
                      key={chip.label}
                      type="button"
                      onClick={() => handleQuickChip(chip)}
                      className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold whitespace-nowrap transition-colors shadow-sm cursor-pointer ${
                        isActive
                          ? 'bg-primary text-on-primary'
                          : 'bg-surface-container-highest/90 text-on-surface-variant hover:bg-primary-container hover:text-on-primary-container'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[14px]">{chip.icon}</span>
                      <span>{chip.label}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Lower Section: Search Results & Selected Shuttle Stop Path */}
      <div className="absolute bottom-20 left-4 right-4 z-20 max-w-md mx-auto pointer-events-none">
        <div className="bg-surface/95 backdrop-blur-xl rounded-2xl shadow-2xl p-3.5 flex flex-col gap-2.5 border border-outline-variant/40 max-h-[38vh] overflow-y-auto pointer-events-auto">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-on-surface">Available Shuttles</h2>
              {selectedStops.length >= 2 && (
                <p className="text-[10px] text-primary font-semibold truncate max-w-[250px]">
                  Map path: {selectedStops.map((s) => s.name.split(' ')[0]).join(' → ')}
                </p>
              )}
            </div>
            <span className="text-xs font-bold text-on-surface-variant">{trips.length} found</span>
          </div>

          {/* Waitlist Success Banner */}
          {waitlistSuccess && (
            <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900 flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5 font-bold">
                <span className="material-symbols-outlined text-amber-600 text-[18px]">hourglass_top</span>
                <span>Waitlist Enrollment Confirmed!</span>
              </div>
              <p>
                You are <strong>#{waitlistSuccess.position}</strong> in line for a party of {waitlistSuccess.partySize}. If a reservation is cancelled, you will be automatically promoted.
              </p>
              {onNavigateToBookings && (
                <button
                  type="button"
                  onClick={onNavigateToBookings}
                  className="mt-1 text-primary font-bold underline text-left cursor-pointer"
                >
                  View in My Bookings →
                </button>
              )}
            </div>
          )}

          {/* Loading */}
          {loading && (
            <div className="py-5 text-center">
              <div className="animate-spin w-6 h-6 border-3 border-primary border-t-transparent rounded-full mx-auto mb-2"></div>
              <p className="text-xs text-on-surface-variant">Finding available shuttles...</p>
            </div>
          )}

          {/* Error */}
          {!loading && searchError && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-3">
              <p className="text-xs font-semibold text-red-700">{searchError}</p>
            </div>
          )}

          {/* No Results */}
          {!loading && !searchError && trips.length === 0 && (
            <div className="py-4 text-center space-y-2">
              <span className="material-symbols-outlined text-3xl text-on-surface-variant">directions_bus</span>
              <p className="text-xs font-semibold text-on-surface">No shuttles matched those filters</p>
              <button
                type="button"
                onClick={() => {
                  setPickup('');
                  setDestination('');
                  setTravelDate('');
                  fetchTrips({ seatsNeeded: partySize });
                }}
                className="px-3 py-1.5 rounded-xl bg-primary/10 text-primary text-xs font-bold cursor-pointer"
              >
                Show All Scheduled Shuttles
              </button>
            </div>
          )}

          {/* Trip Cards */}
          {!loading &&
            !searchError &&
            trips.map((trip, index) => {
              const hasSufficientSeats = trip.availableSeats >= partySize;
              const isSelected = selectedTripIndex === index;
              const tripStops = extractValidStops(trip);

              return (
                <div
                  key={trip.id}
                  onClick={() => setSelectedTripIndex(index)}
                  className={`rounded-xl border p-3 flex flex-col gap-2 transition-all cursor-pointer ${
                    isSelected
                      ? 'border-primary bg-primary/5 shadow-sm'
                      : 'border-outline-variant/50 bg-surface-container-lowest hover:border-primary/40'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <h3 className="font-bold text-sm text-on-surface truncate">
                          {trip.routeName || `Shuttle Trip #${trip.id}`}
                        </h3>
                        {isSelected && (
                          <span className="text-[9px] font-extrabold uppercase px-1.5 py-0.5 rounded bg-primary text-on-primary shrink-0">
                            On Map
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-on-surface-variant mt-0.5">
                        {trip.originName} → {trip.destinationName}
                      </p>
                    </div>

                    <span
                      className={`text-[11px] font-bold whitespace-nowrap px-2 py-0.5 rounded-full ${
                        hasSufficientSeats
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {trip.availableSeats} seats left
                    </span>
                  </div>

                  {/* Ordered Shuttle Stops Pill Strip */}
                  {tripStops.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 text-[10px] text-on-surface-variant bg-surface-container-low px-2 py-1 rounded-lg">
                      {tripStops.map((s, sIdx) => (
                        <React.Fragment key={`${trip.id}-stop-${sIdx}`}>
                          <span className="font-semibold text-on-surface">
                            {sIdx + 1}. {s.name}
                          </span>
                          {sIdx < tripStops.length - 1 && (
                            <span className="text-outline">→</span>
                          )}
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-variant">
                    <span>
                      <span className="material-symbols-outlined text-[14px] align-middle mr-1">
                        schedule
                      </span>
                      {trip.departAt
                        ? new Date(trip.departAt).toLocaleString([], {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })
                        : 'Time unavailable'}
                    </span>
                    <span className="font-medium">
                      {trip.vehicle?.type || 'Shuttle'} · {trip.vehicle?.plateNo}
                    </span>
                  </div>

                  {hasSufficientSeats ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectTrip(trip.id, partySize);
                      }}
                      className="w-full bg-primary text-on-primary rounded-xl px-4 py-2 text-xs font-bold shadow-sm hover:brightness-110 active:scale-98 transition-all cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <span className="material-symbols-outlined text-[16px]">event_seat</span>
                      <span>
                        SELECT SEATS ({partySize} {partySize === 1 ? 'PERSON' : 'PEOPLE'})
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleJoinWaitlist(trip.id);
                      }}
                      disabled={joiningWaitlistTripId === trip.id}
                      className="w-full bg-amber-600 text-white rounded-xl px-4 py-2 text-xs font-bold shadow-sm hover:bg-amber-700 active:scale-98 transition-all cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-50"
                    >
                      <span className="material-symbols-outlined text-[16px]">hourglass_top</span>
                      <span>
                        {joiningWaitlistTripId === trip.id
                          ? 'JOINING WAITLIST...'
                          : `JOIN WAITLIST (PARTY OF ${partySize})`}
                      </span>
                    </button>
                  )}
                </div>
              );
            })}
        </div>
      </div>
    </div>
  );
};
