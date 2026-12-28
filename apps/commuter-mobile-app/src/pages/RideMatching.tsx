import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { routingApi, RideMatchItem, RideOfferItem } from '../api/client';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import { User } from '../types';
import { CORRIDOR_HUB_COORDS, CORRIDOR_HUB_NAMES } from './PublishRideModal';

interface RideMatchingProps {
  user: User | null;
  onStartCarpoolRide?: (tripId: number) => void;
  onTrackCarpoolRide?: (tripId: number) => void;
}

export const RideMatching: React.FC<RideMatchingProps> = ({
  user,
  onStartCarpoolRide,
  onTrackCarpoolRide,
}) => {
  const [activeTab, setActiveTab] = useState<'find' | 'offer' | 'my-rides'>('find');
  const [originName, setOriginName] = useState('Battaramulla Junction');
  const [destName, setDestName] = useState('Colombo Fort CBD');
  const [timeWindow, setTimeWindow] = useState('08:15');
  const [vehicleInput, setVehicleInput] = useState('Hybrid Sedan • WP-CAB-1234');
  const [recurring, setRecurring] = useState(true);
  const [womenOnly, setWomenOnly] = useState(false);
  const [seats, setSeats] = useState(1);

  const [submitting, setSubmitting] = useState(false);
  const [joiningOfferId, setJoiningOfferId] = useState<string | null>(null);
  const [startingTripId, setStartingTripId] = useState<number | null>(null);

  const [publishedOffers, setPublishedOffers] = useState<RideOfferItem[]>([]);
  const [myOffers, setMyOffers] = useState<RideOfferItem[]>([]);
  const [myMatches, setMyMatches] = useState<RideMatchItem[]>([]);
  const [rankedMatches, setRankedMatches] = useState<RideMatchItem[]>([]);
  const [hasSearchedMatches, setHasSearchedMatches] = useState(false);

  const [selectedPreviewPath, setSelectedPreviewPath] = useState<MapCoordinate[] | null>(null);
  const [selectedPreviewLabels, setSelectedPreviewLabels] = useState<{ from: string; to: string } | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ text: string; isError?: boolean } | null>(null);

  const currentUserId = String(user?.id || '');

  const refreshCarpoolState = useCallback(async () => {
    const data = await routingApi.getRides();
    setPublishedOffers(data.offers || []);
    setMyOffers(data.myOffers || []);
    setMyMatches(data.myMatches || []);
  }, []);

  useEffect(() => {
    refreshCarpoolState();
    const poll = setInterval(refreshCarpoolState, 5000);
    const onUpdated = () => refreshCarpoolState();
    window.addEventListener('ecocommute:rides-updated', onUpdated);
    return () => {
      clearInterval(poll);
      window.removeEventListener('ecocommute:rides-updated', onUpdated);
    };
  }, [refreshCarpoolState]);

  // Compute road preview whenever origin/dest selection changes and no explicit card is selected
  useEffect(() => {
    const orig = CORRIDOR_HUB_COORDS[originName];
    const dest = CORRIDOR_HUB_COORDS[destName];
    if (!orig || !dest || originName === destName) return;

    let cancelled = false;
    routingApi
      .computeRoute({ origin: orig, destination: dest, algorithm: 'astar' })
      .then((res) => {
        if (!cancelled && res.path?.length >= 2) {
          setSelectedPreviewPath(res.path);
          setSelectedPreviewLabels({ from: originName, to: destName });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [originName, destName]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (originName === destName) {
      setStatusMessage({ text: 'Origin and destination must be different hubs.', isError: true });
      return;
    }

    const orig = CORRIDOR_HUB_COORDS[originName];
    const dest = CORRIDOR_HUB_COORDS[destName];

    try {
      setSubmitting(true);
      setStatusMessage(null);

      if (activeTab === 'offer') {
        const res = await routingApi.publishRide({
          type: 'offer',
          userId: String(user?.id || '1'),
          userName: user?.fullName || 'Corporate Driver',
          originName,
          destinationName: destName,
          origin: orig,
          destination: dest,
          timeWindowStart: timeWindow,
          recurring,
          womenOnly,
          seats: Math.max(1, seats),
          vehicle: vehicleInput.trim() || 'Corporate Carpool Sedan',
        });

        await refreshCarpoolState();
        if (res?.data?.plannedPath?.length >= 2) {
          setSelectedPreviewPath(res.data.plannedPath);
          setSelectedPreviewLabels({ from: originName, to: destName });
        }
        setStatusMessage({
          text: `Ride offer published (${originName} → ${destName})! Switching to My Carpools so you can start the ride anytime.`,
        });
        setActiveTab('my-rides');
      } else {
        const res = await routingApi.publishRide({
          type: 'request',
          userId: String(user?.id || '1'),
          userName: user?.fullName || 'Commuter Employee',
          originName,
          destinationName: destName,
          origin: orig,
          destination: dest,
          timeWindowStart: timeWindow,
          womenOnly,
          seats: Math.max(1, seats),
        });

        const requestId = res?.data?.id;
        const found = (await routingApi.getMatches(requestId)).filter(
          (m) => String(m.driverUserId || '') !== currentUserId
        );
        setRankedMatches(found);
        setHasSearchedMatches(true);
        if (found.length > 0 && found[0].plannedPath && found[0].plannedPath.length >= 2) {
          setSelectedPreviewPath(found[0].plannedPath);
          setSelectedPreviewLabels({
            from: found[0].originName || originName,
            to: found[0].destinationName || destName,
          });
        }
        setStatusMessage({
          text:
            found.length > 0
              ? `Found ${found.length} matching carpool ride${found.length > 1 ? 's' : ''} within 2.5 km detour!`
              : 'No published ride matched within the 2,500m detour threshold. Check Available Published Rides below or publish an offer!',
        });
      }
    } catch (err: any) {
      setStatusMessage({
        text: err?.message || 'Unable to process ride request.',
        isError: true,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmMatch = async (match: RideMatchItem) => {
    try {
      setStatusMessage(null);
      const res = await routingApi.confirmMatch(match.offerId, match.requestId, match.tripId);
      setRankedMatches((prev) =>
        prev.map((m) =>
          m.offerId === match.offerId && m.requestId === match.requestId
            ? { ...m, status: 'confirmed', tripId: res.tripId ?? m.tripId }
            : m
        )
      );
      await refreshCarpoolState();
      setStatusMessage({
        text: 'Match confirmed! When the rider starts the ride, tap "Track Rider Live" to see their live GPS location.',
      });
    } catch (err: any) {
      setStatusMessage({
        text: err?.message || 'Could not confirm carpool match.',
        isError: true,
      });
    }
  };

  const handleDirectJoinOffer = async (offer: RideOfferItem) => {
    try {
      setJoiningOfferId(offer.id);
      setStatusMessage(null);
      // If passenger selected a custom pickup/dropoff different from each other, try matching with their pickup/dropoff if compatible;
      // otherwise join directly along the offer's route stops so 1-tap join always works smoothly!
      const orig = CORRIDOR_HUB_COORDS[originName];
      const dest = CORRIDOR_HUB_COORDS[destName];
      let res;
      try {
        if (orig && dest && originName !== destName) {
          res = await routingApi.joinRideOffer(offer.id, {
            userName: user?.fullName,
            originName,
            destinationName: destName,
            origin: orig,
            destination: dest,
            seats: 1,
            womenOnly: offer.womenOnly ? true : womenOnly,
          });
        } else {
          res = await routingApi.joinRideOffer(offer.id, {
            userName: user?.fullName,
            seats: 1,
            womenOnly: offer.womenOnly ? true : womenOnly,
          });
        }
      } catch {
        // Fallback to joining directly along the offer's published origin -> destination stops
        res = await routingApi.joinRideOffer(offer.id, {
          userName: user?.fullName,
          seats: 1,
          womenOnly: Boolean(offer.womenOnly),
        });
      }

      if (res.match?.plannedPath && res.match.plannedPath.length >= 2) {
        setSelectedPreviewPath(res.match.plannedPath);
      }
      await refreshCarpoolState();
      setStatusMessage({
        text: res.message || 'Joined carpool ride! View it under My Carpools to track live location.',
      });
      setActiveTab('my-rides');
    } catch (err: any) {
      setStatusMessage({
        text: err?.message || 'Unable to join this carpool offer.',
        isError: true,
      });
    } finally {
      setJoiningOfferId(null);
    }
  };

  const handleStartMyCarpool = async (offer: RideOfferItem) => {
    if (!offer.tripId) return;
    try {
      setStartingTripId(offer.tripId);
      setStatusMessage(null);
      if (offer.tripStatus !== 'in_progress') {
        await routingApi.updateCarpoolTripStatus(offer.tripId, 'in_progress');
      }
      await refreshCarpoolState();
      onStartCarpoolRide?.(offer.tripId);
    } catch (err: any) {
      setStatusMessage({
        text: err?.message || 'Failed to start carpool ride.',
        isError: true,
      });
    } finally {
      setStartingTripId(null);
    }
  };

  const handleCompleteMyCarpool = async (offer: RideOfferItem) => {
    if (!offer.tripId) return;
    try {
      setStartingTripId(offer.tripId);
      await routingApi.updateCarpoolTripStatus(offer.tripId, 'completed');
      await refreshCarpoolState();
      setStatusMessage({ text: 'Carpool ride marked as completed!' });
    } catch (err: any) {
      setStatusMessage({ text: err?.message || 'Failed to complete ride.', isError: true });
    } finally {
      setStartingTripId(null);
    }
  };

  // Passenger matches where current user is the rider (not the host)
  const myPassengerMatches = useMemo(
    () => myMatches.filter((m) => String(m.riderUserId) === currentUserId),
    [myMatches, currentUserId]
  );

  // Open offers published by other colleagues (or all open offers)
  const openOffers = useMemo(
    () =>
      publishedOffers.filter(
        (o) => o.tripStatus !== 'completed' && o.tripStatus !== 'cancelled'
      ),
    [publishedOffers]
  );

  const myCarpoolsCount = myOffers.length + myPassengerMatches.length;

  const previewPath: MapCoordinate[] = useMemo(() => {
    if (selectedPreviewPath && selectedPreviewPath.length >= 2) {
      return selectedPreviewPath;
    }
    const orig = CORRIDOR_HUB_COORDS[originName] || CORRIDOR_HUB_COORDS['Battaramulla Junction'];
    const dest = CORRIDOR_HUB_COORDS[destName] || CORRIDOR_HUB_COORDS['Colombo Fort CBD'];
    return [orig, dest];
  }, [selectedPreviewPath, originName, destName]);

  const previewMarkers: SharedMapMarker[] = useMemo(() => {
    if (previewPath.length < 2) return [];
    return [
      {
        lat: previewPath[0].lat,
        lng: previewPath[0].lng,
        label: 'A',
        title: selectedPreviewLabels?.from || originName,
        color: '#0d631b',
      },
      {
        lat: previewPath[previewPath.length - 1].lat,
        lng: previewPath[previewPath.length - 1].lng,
        label: 'B',
        title: selectedPreviewLabels?.to || destName,
        color: '#ba1a1a',
      },
    ];
  }, [previewPath, selectedPreviewLabels, originName, destName]);

  return (
    <div className="max-w-lg mx-auto w-full px-4 py-3 pb-24 space-y-4 font-sans">
      {/* Mode Switcher Card */}
      <div className="bg-surface-container-lowest rounded-2xl p-4 border border-outline-variant/30 shadow-sm space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-on-surface">Carpool &amp; Ride Matching</h2>
            <p className="text-xs text-on-surface-variant">
              Publish rides, match along your corridor &amp; share live GPS
            </p>
          </div>
          <span className="text-[11px] font-bold text-primary bg-primary/10 px-2.5 py-1 rounded-full">
            {openOffers.length} Live Offer{openOffers.length === 1 ? '' : 's'}
          </span>
        </div>

        {/* 3-Tab Navigation */}
        <div className="grid grid-cols-3 rounded-xl bg-surface-container p-1 text-xs font-bold gap-1">
          <button
            type="button"
            onClick={() => {
              setActiveTab('find');
              setSeats(1);
            }}
            className={`py-2 rounded-lg transition-all cursor-pointer ${
              activeTab === 'find' ? 'bg-primary text-on-primary shadow-sm' : 'text-on-surface-variant'
            }`}
          >
            Find Ride
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab('offer');
              if (seats < 2) setSeats(3);
            }}
            className={`py-2 rounded-lg transition-all cursor-pointer ${
              activeTab === 'offer' ? 'bg-primary text-on-primary shadow-sm' : 'text-on-surface-variant'
            }`}
          >
            Publish Ride
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('my-rides')}
            className={`py-2 rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 ${
              activeTab === 'my-rides' ? 'bg-primary text-on-primary shadow-sm' : 'text-on-surface-variant'
            }`}
          >
            <span>My Carpools</span>
            {myCarpoolsCount > 0 && (
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                  activeTab === 'my-rides'
                    ? 'bg-white/25 text-white'
                    : 'bg-primary/15 text-primary'
                }`}
              >
                {myCarpoolsCount}
              </span>
            )}
          </button>
        </div>

        {statusMessage && (
          <div
            className={`p-3 rounded-xl text-xs font-medium border flex items-start gap-2 ${
              statusMessage.isError
                ? 'bg-error-container text-on-error-container border-error/30'
                : 'bg-emerald-50 text-emerald-900 border-emerald-200'
            }`}
          >
            <span className="material-symbols-outlined text-[16px] shrink-0 mt-0.5">
              {statusMessage.isError ? 'error' : 'check_circle'}
            </span>
            <span>{statusMessage.text}</span>
          </div>
        )}

        {/* Find / Offer Form */}
        {activeTab !== 'my-rides' && (
          <form onSubmit={handleSubmit} className="space-y-3 text-xs pt-1">
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="font-semibold text-on-surface-variant">Pickup Hub</span>
                <select
                  value={originName}
                  onChange={(e) => setOriginName(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-2.5 py-2 font-medium text-on-surface"
                >
                  {CORRIDOR_HUB_NAMES.map((label) => (
                    <option key={label} value={label}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="font-semibold text-on-surface-variant">Destination Hub</span>
                <select
                  value={destName}
                  onChange={(e) => setDestName(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-2.5 py-2 font-medium text-on-surface"
                >
                  {CORRIDOR_HUB_NAMES.map((label) => (
                    <option key={label} value={label}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="font-semibold text-on-surface-variant">Departure Time</span>
                <input
                  type="time"
                  value={timeWindow}
                  onChange={(e) => setTimeWindow(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-2.5 py-2 font-medium text-on-surface"
                />
              </label>
              <label className="block">
                <span className="font-semibold text-on-surface-variant">
                  {activeTab === 'offer' ? 'Seats Offered' : 'Seats Needed'}
                </span>
                <select
                  value={seats}
                  onChange={(e) => setSeats(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-2.5 py-2 font-semibold text-on-surface"
                >
                  {[1, 2, 3, 4].map((n) => (
                    <option key={n} value={n}>
                      {n} {n === 1 ? 'Seat' : 'Seats'}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {activeTab === 'offer' && (
              <label className="block">
                <span className="font-semibold text-on-surface-variant">Vehicle Model &amp; Plate</span>
                <input
                  type="text"
                  value={vehicleInput}
                  onChange={(e) => setVehicleInput(e.target.value)}
                  placeholder="e.g. Hybrid Sedan • WP-CAB-1234"
                  className="mt-1 w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-3 py-2 font-medium text-on-surface"
                />
              </label>
            )}

            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 font-medium text-on-surface cursor-pointer">
                <input
                  type="checkbox"
                  checked={recurring}
                  onChange={(e) => setRecurring(e.target.checked)}
                  className="accent-primary"
                />
                <span>Recurring weekday</span>
              </label>
              <label className="flex items-center gap-2 font-medium text-on-surface cursor-pointer">
                <input
                  type="checkbox"
                  checked={womenOnly}
                  onChange={(e) => setWomenOnly(e.target.checked)}
                  className="accent-primary"
                />
                <span>Women-only match</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 rounded-xl bg-primary text-on-primary font-bold shadow hover:bg-primary-container transition-all cursor-pointer disabled:opacity-50"
            >
              {submitting
                ? activeTab === 'offer'
                  ? 'Publishing Ride Offer...'
                  : 'Computing A* Route Overlap...'
                : activeTab === 'find'
                  ? 'Search Ranked Corridor Matches'
                  : 'Publish Carpool Ride Offer'}
            </button>
          </form>
        )}
      </div>

      {/* Real Road-Network Map Preview */}
      <div className="relative">
        <SharedRouteMap
          routePolyline={previewPath}
          markers={previewMarkers}
          heightClass="h-48"
        />
        {selectedPreviewLabels && (
          <div className="mt-1.5 px-1 flex items-center justify-between text-[11px] text-on-surface-variant">
            <span className="font-semibold truncate">
              Corridor: {selectedPreviewLabels.from} → {selectedPreviewLabels.to}
            </span>
            <span className="text-primary font-bold shrink-0">
              {previewPath.length} road pts
            </span>
          </div>
        )}
      </div>

      {/* TAB 1: FIND RIDE — Ranked Search Results + All Published Carpool Rides */}
      {activeTab === 'find' && (
        <div className="space-y-4">
          {hasSearchedMatches && (
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-primary">
                Ranked Route-Overlap Matches ({rankedMatches.length})
              </h3>

              {rankedMatches.length === 0 ? (
                <div className="p-3.5 rounded-2xl bg-surface-container-lowest border border-outline-variant/30 text-xs text-on-surface-variant">
                  No published ride offer was within 2,500m detour for {originName} → {destName}. You can still join any open ride offer below!
                </div>
              ) : (
                rankedMatches.map((m) => {
                  const isLive = m.tripStatus === 'in_progress';
                  return (
                    <div
                      key={`${m.offerId}-${m.requestId}`}
                      onClick={() => {
                        if (m.plannedPath && m.plannedPath.length >= 2) {
                          setSelectedPreviewPath(m.plannedPath);
                          setSelectedPreviewLabels({
                            from: m.originName || originName,
                            to: m.destinationName || destName,
                          });
                        }
                      }}
                      className="p-3.5 rounded-2xl border border-primary/40 bg-surface-container-lowest shadow-sm space-y-2.5 cursor-pointer"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-bold text-on-surface">{m.driverName}</span>
                            {isLive && (
                              <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-extrabold animate-pulse">
                                LIVE
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-on-surface-variant">
                            {m.driverVehicle} · {m.originName} → {m.destinationName}
                          </div>
                        </div>
                        <span className="px-2.5 py-1 rounded-full bg-primary/10 text-primary text-xs font-extrabold shrink-0">
                          {m.overlapPct}% overlap
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-[11px] text-on-surface-variant">
                        <span>Detour added: +{m.detourAddedM} m</span>
                        <span className="text-emerald-700 font-semibold">
                          -{m.co2SavedKg} kg CO₂ saved
                        </span>
                      </div>

                      <div className="flex justify-end gap-2">
                        {m.status === 'confirmed' && m.tripId && onTrackCarpoolRide && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onTrackCarpoolRide(m.tripId!);
                            }}
                            className="px-3.5 py-1.5 rounded-xl bg-secondary text-on-secondary text-xs font-bold cursor-pointer flex items-center gap-1"
                          >
                            <span className="material-symbols-outlined text-[15px]">radar</span>
                            <span>Track Rider Live</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={m.status === 'confirmed'}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleConfirmMatch(m);
                          }}
                          className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                            m.status === 'confirmed'
                              ? 'bg-emerald-100 text-emerald-800 cursor-default'
                              : 'bg-primary text-on-primary hover:bg-primary-container'
                          }`}
                        >
                          {m.status === 'confirmed' ? 'Confirmed ✓' : 'Confirm Match'}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Live Feed of All Published Carpool Ride Offers */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                Available Published Rides ({openOffers.length})
              </h3>
              <button
                type="button"
                onClick={refreshCarpoolState}
                className="text-xs font-bold text-primary hover:underline cursor-pointer flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[14px]">refresh</span>
                <span>Refresh</span>
              </button>
            </div>

            {openOffers.length === 0 ? (
              <div className="p-5 rounded-2xl bg-surface-container-lowest border border-outline-variant/30 text-center space-y-2">
                <span className="material-symbols-outlined text-3xl text-outline">directions_car</span>
                <p className="text-xs font-bold text-on-surface">No carpool offers published yet</p>
                <p className="text-[11px] text-on-surface-variant">
                  Switch to the <strong>Publish Ride</strong> tab to publish the first colleague carpool ride!
                </p>
              </div>
            ) : (
              openOffers.map((offer) => {
                const isMine = String(offer.userId) === currentUserId;
                const alreadyJoinedMatch = myPassengerMatches.find((m) => m.offerId === offer.id);
                const isLive = offer.tripStatus === 'in_progress';
                const seatsLeft = offer.seatsAvailable ?? 0;

                return (
                  <div
                    key={offer.id}
                    onClick={() => {
                      if (offer.plannedPath && offer.plannedPath.length >= 2) {
                        setSelectedPreviewPath(offer.plannedPath);
                        setSelectedPreviewLabels({
                          from: offer.originName || 'Origin',
                          to: offer.destinationName || 'Destination',
                        });
                      }
                    }}
                    className="p-3.5 rounded-2xl border border-outline-variant/40 hover:border-primary/50 bg-surface-container-lowest shadow-sm space-y-2.5 transition-all cursor-pointer"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm font-bold text-on-surface">
                            {offer.userName || 'Corporate Driver'}
                          </span>
                          {isMine && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                              Your Offer
                            </span>
                          )}
                          {offer.womenOnly && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-pink-100 text-pink-800">
                              Women-Only
                            </span>
                          )}
                          {isLive && (
                            <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-600 text-white animate-pulse">
                              LIVE · EN ROUTE
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-semibold text-on-surface mt-1">
                          {offer.originName} → {offer.destinationName}
                        </p>
                        <p className="text-[11px] text-on-surface-variant mt-0.5">
                          {offer.vehicle || 'Corporate Carpool'} · Departs {offer.timeWindowStart || '08:00'}
                        </p>
                      </div>

                      <span
                        className={`px-2.5 py-1 rounded-full text-[11px] font-bold shrink-0 ${
                          seatsLeft > 0
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {seatsLeft} seat{seatsLeft === 1 ? '' : 's'} left
                      </span>
                    </div>

                    {offer.matchedRiders && offer.matchedRiders.length > 0 && (
                      <div className="text-[11px] text-on-surface-variant bg-surface-container-low px-2.5 py-1.5 rounded-xl">
                        Matched riders: <strong>{offer.matchedRiders.map((r) => r.name).join(', ')}</strong>
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      {isMine ? (
                        offer.tripId && (
                          <button
                            type="button"
                            disabled={startingTripId === offer.tripId}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleStartMyCarpool(offer);
                            }}
                            className="px-3.5 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold cursor-pointer flex items-center gap-1"
                          >
                            <span className="material-symbols-outlined text-[15px]">navigation</span>
                            <span>
                              {isLive ? 'Open Live Nav' : 'Start Ride & Share GPS'}
                            </span>
                          </button>
                        )
                      ) : alreadyJoinedMatch ? (
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-emerald-700">Joined ✓</span>
                          {(alreadyJoinedMatch.tripId || offer.tripId) && onTrackCarpoolRide && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onTrackCarpoolRide((alreadyJoinedMatch.tripId || offer.tripId)!);
                              }}
                              className="px-3.5 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold cursor-pointer flex items-center gap-1"
                            >
                              <span className="material-symbols-outlined text-[15px]">radar</span>
                              <span>{isLive ? 'View Live Location' : 'Track Ride'}</span>
                            </button>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={seatsLeft <= 0 || joiningOfferId === offer.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDirectJoinOffer(offer);
                          }}
                          className="px-4 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold hover:bg-primary-container transition-all cursor-pointer disabled:opacity-50 flex items-center gap-1"
                        >
                          <span className="material-symbols-outlined text-[15px]">person_add</span>
                          <span>
                            {joiningOfferId === offer.id
                              ? 'Matching...'
                              : seatsLeft > 0
                                ? 'Join & Match Ride'
                                : 'Full'}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* TAB 3: MY CARPOOLS — Host Ride Controls & Passenger Live Tracking */}
      {activeTab === 'my-rides' && (
        <div className="space-y-4">
          {/* Section A: Rides I Published (As Rider / Host) */}
          <div className="space-y-2.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-primary">
              Rides I Published ({myOffers.length})
            </h3>
            {myOffers.length === 0 ? (
              <div className="p-3.5 rounded-2xl bg-surface-container-lowest border border-outline-variant/30 text-xs text-on-surface-variant">
                You haven&apos;t published a carpool ride yet. Use <strong>Publish Ride</strong> to share empty seats.
              </div>
            ) : (
              myOffers.map((offer) => {
                const isLive = offer.tripStatus === 'in_progress';
                const isCompleted = offer.tripStatus === 'completed';
                return (
                  <div
                    key={offer.id}
                    className="p-4 rounded-2xl border border-primary/30 bg-surface-container-lowest shadow-sm space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="text-[10px] font-mono font-bold text-primary uppercase">
                          Carpool Trip #{offer.tripId || '—'} · {offer.timeWindowStart}
                        </span>
                        <h4 className="text-sm font-bold text-on-surface mt-0.5">
                          {offer.originName} → {offer.destinationName}
                        </h4>
                        <p className="text-[11px] text-on-surface-variant">
                          {offer.vehicle} · {offer.seatsAvailable} seat(s) remaining
                        </p>
                      </div>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold uppercase ${
                          isLive
                            ? 'bg-emerald-600 text-white animate-pulse'
                            : isCompleted
                              ? 'bg-slate-200 text-slate-700'
                              : 'bg-secondary-fixed text-on-secondary-fixed'
                        }`}
                      >
                        {isLive ? 'Live · Sharing GPS' : offer.tripStatus || 'scheduled'}
                      </span>
                    </div>

                    {/* Matched Passengers List */}
                    <div className="bg-surface-container-low p-2.5 rounded-xl space-y-1.5">
                      <span className="text-[10px] font-bold uppercase text-on-surface-variant block">
                        Matched Passengers ({offer.matchedRiders?.length || 0})
                      </span>
                      {!offer.matchedRiders || offer.matchedRiders.length === 0 ? (
                        <p className="text-xs text-on-surface-variant">
                          Waiting for colleagues to match — you can still start the ride anytime to broadcast live GPS.
                        </p>
                      ) : (
                        offer.matchedRiders.map((r, idx) => (
                          <div
                            key={`${offer.id}-r-${idx}`}
                            className="flex items-center justify-between text-xs bg-surface-container-lowest px-2.5 py-1.5 rounded-lg border border-outline-variant/20"
                          >
                            <span className="font-bold text-on-surface">{r.name}</span>
                            <span className="text-[11px] text-on-surface-variant">
                              {r.originName} → {r.destinationName} ({r.seats} seat)
                            </span>
                          </div>
                        ))
                      )}
                    </div>

                    {!isCompleted && offer.tripId && (
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={startingTripId === offer.tripId}
                          onClick={() => handleStartMyCarpool(offer)}
                          className="flex-1 py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold shadow-sm hover:brightness-110 cursor-pointer flex items-center justify-center gap-1.5"
                        >
                          <span className="material-symbols-outlined text-[16px]">
                            {isLive ? 'navigation' : 'play_arrow'}
                          </span>
                          <span>
                            {startingTripId === offer.tripId
                              ? 'Starting...'
                              : isLive
                                ? 'Open Live Navigation (Sharing GPS)'
                                : 'Start Ride & Share Live Location'}
                          </span>
                        </button>
                        {isLive && (
                          <button
                            type="button"
                            disabled={startingTripId === offer.tripId}
                            onClick={() => handleCompleteMyCarpool(offer)}
                            className="px-3 py-2.5 rounded-xl bg-surface-container-high text-on-surface text-xs font-bold cursor-pointer"
                          >
                            Complete
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Section B: Rides I Joined (As Passenger) */}
          <div className="space-y-2.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-secondary">
              Rides I Matched As Passenger ({myPassengerMatches.length})
            </h3>
            {myPassengerMatches.length === 0 ? (
              <div className="p-3.5 rounded-2xl bg-surface-container-lowest border border-outline-variant/30 text-xs text-on-surface-variant">
                You haven&apos;t joined a colleague&apos;s carpool ride yet. Browse <strong>Find Ride</strong> to match!
              </div>
            ) : (
              myPassengerMatches.map((m) => {
                const isLive = m.tripStatus === 'in_progress';
                const isCompleted = m.tripStatus === 'completed';
                return (
                  <div
                    key={`${m.offerId}-${m.requestId}`}
                    className={`p-4 rounded-2xl border bg-surface-container-lowest shadow-sm space-y-3 ${
                      isLive ? 'border-emerald-500 ring-2 ring-emerald-500/15' : 'border-outline-variant/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-sm font-bold text-on-surface">
                            Driver: {m.driverName || 'Corporate Host'}
                          </span>
                          {isLive && (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-extrabold animate-pulse">
                              RIDE STARTED · LIVE GPS
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-semibold text-on-surface mt-1">
                          {m.riderOriginName || m.originName} → {m.riderDestinationName || m.destinationName}
                        </p>
                        <p className="text-[11px] text-on-surface-variant mt-0.5">
                          {m.driverVehicle} · {m.overlapPct}% route overlap · -{m.co2SavedKg} kg CO₂
                        </p>
                      </div>

                      {!isLive && (
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-100 text-emerald-800">
                          {isCompleted ? 'Completed' : 'Confirmed'}
                        </span>
                      )}
                    </div>

                    {m.tripId && onTrackCarpoolRide && (
                      <button
                        type="button"
                        onClick={() => onTrackCarpoolRide(m.tripId!)}
                        className={`w-full py-2.5 rounded-xl text-xs font-bold shadow-sm cursor-pointer flex items-center justify-center gap-1.5 ${
                          isLive
                            ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                            : 'bg-primary text-on-primary hover:brightness-110'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[16px]">radar</span>
                        <span>
                          {isLive
                            ? 'View Rider Live Location Now'
                            : 'Open Live Tracking Map'}
                        </span>
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};
