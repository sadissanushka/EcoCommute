import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { routingApi, RideMatchItem, RideOfferItem } from '../api/client';
import { SharedRouteMap, MapCoordinate, SharedMapMarker } from '../components/SharedRouteMap';
import { RideCarbonSplitCard, PowertrainType } from '../components/RideCarbonSplitCard';
import { User } from '../types';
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

interface RideMatchingProps {
  user: User | null;
  roleMode?: 'passenger' | 'driver';
  onStartCarpoolRide?: (tripId: number) => void;
  onTrackCarpoolRide?: (tripId: number) => void;
  onNavigateToPreferences?: () => void;
}

export const RideMatching: React.FC<RideMatchingProps> = ({
  user,
  roleMode,
  onStartCarpoolRide,
  onTrackCarpoolRide,
  onNavigateToPreferences,
}) => {
  const commutePlan = useMemo(
    () => resolveActiveCommutePlan(user?.preferences),
    [user?.preferences]
  );
  const [activeTab, setActiveTab] = useState<'find' | 'offer' | 'my-rides'>(() =>
    roleMode === 'driver' ? 'offer' : 'find'
  );

  useEffect(() => {
    if (roleMode === 'driver' && activeTab === 'find') {
      setActiveTab('offer');
      setSeats((s) => (s < 2 ? 3 : s));
    } else if (roleMode === 'passenger' && activeTab === 'offer') {
      setActiveTab('find');
      setSeats(1);
    }
  }, [roleMode]);

  // Real GPS / Searched / Map-Picked Origin & Destination (no hardcoded demo presets!)
  const [originQuery, setOriginQuery] = useState('');
  const [originCoord, setOriginCoord] = useState<{ lat: number; lng: number } | null>(null);
  const [originResults, setOriginResults] = useState<PlaceOption[]>([]);

  const [destQuery, setDestQuery] = useState(() => commutePlan.destinationName || '');
  const [destCoord, setDestCoord] = useState<{ lat: number; lng: number } | null>(() =>
    commutePlan.destinationCoord
  );
  const [destResults, setDestResults] = useState<PlaceOption[]>([]);

  const [mapPickTarget, setMapPickTarget] = useState<'origin' | 'destination'>('destination');
  const [locatingField, setLocatingField] = useState<'origin' | 'destination' | null>(null);

  const [timeWindow, setTimeWindow] = useState(() => commutePlan.targetTime24);
  const [vehicleInput, setVehicleInput] = useState(
    () => user?.preferences?.defaultVehicle || ''
  );
  const [recurring, setRecurring] = useState(
    () => (user?.preferences?.commuteDays?.length ?? 5) > 0
  );
  const [womenOnly, setWomenOnly] = useState(() => commutePlan.womenOnly);
  const [seats, setSeats] = useState(1);

  const [submitting, setSubmitting] = useState(false);
  const [joiningOfferId, setJoiningOfferId] = useState<string | null>(null);
  const [startingTripId, setStartingTripId] = useState<number | null>(null);

  const [publishedOffers, setPublishedOffers] = useState<RideOfferItem[]>([]);
  const [myOffers, setMyOffers] = useState<RideOfferItem[]>([]);
  const [myMatches, setMyMatches] = useState<RideMatchItem[]>([]);
  const [rankedMatches, setRankedMatches] = useState<RideMatchItem[]>([]);
  const [hasSearchedMatches, setHasSearchedMatches] = useState(false);

  const [selectedPreviewPath, setSelectedPreviewPath] = useState<MapCoordinate[]>([]);
  const [routeDistanceKm, setRouteDistanceKm] = useState<number | null>(null);
  const [fuelType, setFuelType] = useState<PowertrainType>('HYBRID');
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

  // Sync saved preferences when user profile finishes hydrating from /auth/me
  useEffect(() => {
    if (!user?.preferences) return;
    setTimeWindow((prev) => (prev === '08:15' || prev === '08:00' ? commutePlan.targetTime24 : prev));
    if (user.preferences.womenOnly !== undefined) {
      setWomenOnly(Boolean(user.preferences.womenOnly));
    }
    if (user.preferences.defaultVehicle && !vehicleInput) {
      setVehicleInput(user.preferences.defaultVehicle);
    }
    if (!destCoord && commutePlan.destinationCoord) {
      setDestCoord(commutePlan.destinationCoord);
      setDestQuery(commutePlan.destinationName);
    }
  }, [user?.preferences]);

  const applySavedDirection = (dir: 'to_office' | 'to_home') => {
    const hCoord = isValidCoord(user?.preferences?.homeCoord) ? user!.preferences!.homeCoord! : null;
    const hName = user?.preferences?.homeAddress || '';
    const wCoord = isValidCoord(user?.preferences?.officeCoord)
      ? user!.preferences!.officeCoord!
      : null;
    const wName = user?.preferences?.officeAddress || user?.preferences?.workHub || '';

    if (dir === 'to_office') {
      if (hCoord || hName) {
        setOriginCoord(hCoord);
        setOriginQuery(hName);
      }
      if (wCoord || wName) {
        setDestCoord(wCoord);
        setDestQuery(wName);
      }
      setTimeWindow(to24HourTime(user?.preferences?.morningTime, '08:00'));
    } else {
      if (wCoord || wName) {
        setOriginCoord(wCoord);
        setOriginQuery(wName);
      }
      if (hCoord || hName) {
        setDestCoord(hCoord);
        setDestQuery(hName);
      }
      setTimeWindow(to24HourTime(user?.preferences?.eveningTime, '17:30'));
    }
    setOriginResults([]);
    setDestResults([]);
  };

  // Automatically read the user's real live GPS location for Pickup on mount if available (or fall back to user's own saved GPS pin)
  useEffect(() => {
    let active = true;
    setLocatingField('origin');
    acquireCurrentGpsPosition(10000)
      .then(async (fix) => {
        if (!active) return;
        setOriginCoord({ lat: fix.lat, lng: fix.lng });
        const label = await reverseGeocodeName(fix.lat, fix.lng);
        if (active) setOriginQuery(label);
      })
      .catch(() => {
        if (active && commutePlan.originCoord) {
          setOriginCoord(commutePlan.originCoord);
          setOriginQuery(commutePlan.originName);
        }
      })
      .finally(() => {
        if (active) setLocatingField(null);
      });
    return () => {
      active = false;
    };
  }, []);

  // Compute real street-by-street OSM road path whenever both real coordinates exist
  useEffect(() => {
    if (!originCoord || !destCoord) {
      setRouteDistanceKm(null);
      return;
    }
    let cancelled = false;
    routingApi
      .computeRoute({ origin: originCoord, destination: destCoord, algorithm: 'astar' })
      .then((res) => {
        if (!cancelled && res.path?.length >= 2) {
          setSelectedPreviewPath(res.path);
          setRouteDistanceKm(Number((res.distanceM / 1000).toFixed(1)));
          setSelectedPreviewLabels({
            from: originQuery || `${originCoord.lat.toFixed(4)}, ${originCoord.lng.toFixed(4)}`,
            to: destQuery || `${destCoord.lat.toFixed(4)}, ${destCoord.lng.toFixed(4)}`,
          });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [originCoord, destCoord]);

  const handleUseRealGps = async (target: 'origin' | 'destination') => {
    try {
      setStatusMessage(null);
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
      setStatusMessage({
        text: err?.message || 'Unable to acquire real GPS position.',
        isError: true,
      });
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
    if (activeTab === 'my-rides') return;
    setStatusMessage(null);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);

    if (!user?.id) {
      setStatusMessage({ text: 'Please sign in to publish or match rides.', isError: true });
      return;
    }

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
      setStatusMessage({
        text: 'Set your Pickup using "Use My GPS", searching a street, or tapping Pickup (A) on the map.',
        isError: true,
      });
      return;
    }
    if (!finalDest) {
      setStatusMessage({
        text: 'Set your Destination by searching a street/office or tapping Destination (B) on the map.',
        isError: true,
      });
      return;
    }
    if (Math.hypot(finalOrigin.lat - finalDest.lat, finalOrigin.lng - finalDest.lng) < 0.0005) {
      setStatusMessage({
        text: 'Pickup and destination must be at different coordinates.',
        isError: true,
      });
      return;
    }
    if (activeTab === 'offer' && !vehicleInput.trim()) {
      setStatusMessage({
        text: 'Please enter your real vehicle model and registration plate.',
        isError: true,
      });
      return;
    }

    try {
      setSubmitting(true);

      if (activeTab === 'offer') {
        const res = await routingApi.publishRide({
          type: 'offer',
          userId: String(user.id),
          userName: user.fullName,
          originName: finalOriginName || `${finalOrigin.lat.toFixed(4)}, ${finalOrigin.lng.toFixed(4)}`,
          destinationName: finalDestName || `${finalDest.lat.toFixed(4)}, ${finalDest.lng.toFixed(4)}`,
          origin: finalOrigin,
          destination: finalDest,
          timeWindowStart: timeWindow,
          recurring,
          womenOnly,
          seats: Math.max(1, seats),
          vehicle: vehicleInput.trim(),
        });

        await refreshCarpoolState();
        if (res?.data?.plannedPath?.length >= 2) {
          setSelectedPreviewPath(res.data.plannedPath);
          setSelectedPreviewLabels({
            from: res.data.originName || finalOriginName,
            to: res.data.destinationName || finalDestName,
          });
        }
        setStatusMessage({
          text: `Ride offer published! Open My Carpools to start your ride and broadcast real-time GPS.`,
        });
        setActiveTab('my-rides');
      } else {
        const res = await routingApi.publishRide({
          type: 'request',
          userId: String(user.id),
          userName: user.fullName,
          originName: finalOriginName || `${finalOrigin.lat.toFixed(4)}, ${finalOrigin.lng.toFixed(4)}`,
          destinationName: finalDestName || `${finalDest.lat.toFixed(4)}, ${finalDest.lng.toFixed(4)}`,
          origin: finalOrigin,
          destination: finalDest,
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
            from: found[0].originName || finalOriginName,
            to: found[0].destinationName || finalDestName,
          });
        }
        setStatusMessage({
          text:
            found.length > 0
              ? `Found ${found.length} matching carpool ride${found.length > 1 ? 's' : ''} within 2.5 km road detour!`
              : 'No published ride matched within 2,500m detour for those coordinates. Browse open rides below!',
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
        text: 'Match confirmed! Tap "Track Rider Live" to view the rider\'s real GPS location when the ride starts.',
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

      let res;
      if (originCoord && destCoord) {
        try {
          res = await routingApi.joinRideOffer(offer.id, {
            userName: user?.fullName,
            originName: originQuery || undefined,
            destinationName: destQuery || undefined,
            origin: originCoord,
            destination: destCoord,
            seats: 1,
            womenOnly: offer.womenOnly ? true : womenOnly,
          });
        } catch {
          res = await routingApi.joinRideOffer(offer.id, {
            userName: user?.fullName,
            seats: 1,
            womenOnly: Boolean(offer.womenOnly),
          });
        }
      } else {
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
        text: res.message || 'Joined carpool ride! Open Live Tracking to view the rider\'s real GPS.',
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

  const myPassengerMatches = useMemo(
    () => myMatches.filter((m) => String(m.riderUserId) === currentUserId),
    [myMatches, currentUserId]
  );

  const openOffers = useMemo(
    () =>
      publishedOffers.filter(
        (o) => o.tripStatus !== 'completed' && o.tripStatus !== 'cancelled'
      ),
    [publishedOffers]
  );

  const myCarpoolsCount = myOffers.length + myPassengerMatches.length;

  const previewMarkers: SharedMapMarker[] = useMemo(() => {
    if (selectedPreviewPath.length >= 2) {
      return [
        {
          lat: selectedPreviewPath[0].lat,
          lng: selectedPreviewPath[0].lng,
          label: 'A',
          title: selectedPreviewLabels?.from || originQuery || 'Pickup',
          color: '#0d631b',
        },
        {
          lat: selectedPreviewPath[selectedPreviewPath.length - 1].lat,
          lng: selectedPreviewPath[selectedPreviewPath.length - 1].lng,
          label: 'B',
          title: selectedPreviewLabels?.to || destQuery || 'Destination',
          color: '#ba1a1a',
        },
      ];
    }
    const list: SharedMapMarker[] = [];
    if (originCoord) {
      list.push({
        lat: originCoord.lat,
        lng: originCoord.lng,
        label: 'A',
        title: originQuery || 'Pickup',
        color: '#0d631b',
      });
    }
    if (destCoord) {
      list.push({
        lat: destCoord.lat,
        lng: destCoord.lng,
        label: 'B',
        title: destQuery || 'Destination',
        color: '#ba1a1a',
      });
    }
    return list;
  }, [selectedPreviewPath, selectedPreviewLabels, originCoord, destCoord, originQuery, destQuery]);

  return (
    <div className="max-w-lg mx-auto w-full px-4 py-3 pb-24 space-y-4 font-sans">
      {/* Mode Switcher Card */}
      <div className="bg-surface-container-lowest rounded-2xl p-4 border border-outline-variant/30 shadow-sm space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-on-surface">
              {roleMode === 'driver'
                ? 'Offer a Carpool Ride'
                : roleMode === 'passenger'
                  ? 'Find a Colleague Carpool'
                  : 'Carpool & Ride Matching'}
            </h2>
            <p className="text-xs text-on-surface-variant">
              {roleMode === 'driver'
                ? 'Publish seats along your real GPS route & share fuel costs'
                : 'Use real device GPS or tap the map to match nearby rides'}
            </p>
          </div>
          <span className="text-[11px] font-bold text-primary bg-primary/10 px-2.5 py-1 rounded-full shrink-0">
            {openOffers.length} Live Offer{openOffers.length === 1 ? '' : 's'}
          </span>
        </div>

        {/* Role-Scoped Tab Navigation */}
        <div
          className={`grid ${roleMode ? 'grid-cols-2' : 'grid-cols-3'} rounded-xl bg-surface-container p-1 text-xs font-bold gap-1`}
        >
          {roleMode !== 'driver' && (
            <button
              type="button"
              onClick={() => {
                setActiveTab('find');
                setSeats(1);
              }}
              className={`py-2 rounded-lg transition-all cursor-pointer ${
                activeTab === 'find'
                  ? 'bg-primary text-on-primary shadow-sm'
                  : 'text-on-surface-variant'
              }`}
            >
              Find Ride
            </button>
          )}
          {roleMode !== 'passenger' && (
            <button
              type="button"
              onClick={() => {
                setActiveTab('offer');
                if (seats < 2) setSeats(3);
              }}
              className={`py-2 rounded-lg transition-all cursor-pointer ${
                activeTab === 'offer'
                  ? 'bg-primary text-on-primary shadow-sm'
                  : 'text-on-surface-variant'
              }`}
            >
              Publish Ride
            </button>
          )}
          <button
            type="button"
            onClick={() => setActiveTab('my-rides')}
            className={`py-2 rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 ${
              activeTab === 'my-rides'
                ? 'bg-primary text-on-primary shadow-sm'
                : 'text-on-surface-variant'
            }`}
          >
            <span>
              {roleMode === 'driver'
                ? 'My Published'
                : roleMode === 'passenger'
                  ? 'My Joined Rides'
                  : 'My Carpools'}
            </span>
            {(roleMode === 'driver'
              ? myOffers.length
              : roleMode === 'passenger'
                ? myMatches.length
                : myCarpoolsCount) > 0 && (
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                  activeTab === 'my-rides'
                    ? 'bg-white/25 text-white'
                    : 'bg-primary/15 text-primary'
                }`}
              >
                {roleMode === 'driver'
                  ? myOffers.length
                  : roleMode === 'passenger'
                    ? myMatches.length
                    : myCarpoolsCount}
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

        {/* Find / Offer Form using Real GPS + Real Place Search + Map Tap */}
        {activeTab !== 'my-rides' && (
          <form onSubmit={handleSubmit} className="space-y-3 text-xs pt-1">
            {/* Saved Daily Route Quick-Fill Strip */}
            <div className="flex items-center justify-between gap-1.5 flex-wrap bg-surface-container-low px-2.5 py-2 rounded-xl border border-outline-variant/25">
              {commutePlan.hasHome || commutePlan.hasOffice ? (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[10px] font-bold uppercase text-on-surface-variant">
                    Saved Route:
                  </span>
                  <button
                    type="button"
                    onClick={() => applySavedDirection('to_office')}
                    className="px-2 py-0.5 rounded-full bg-primary/10 text-primary font-bold text-[11px] hover:bg-primary/20 cursor-pointer"
                  >
                    Home → Office
                  </button>
                  <button
                    type="button"
                    onClick={() => applySavedDirection('to_home')}
                    className="px-2 py-0.5 rounded-full bg-secondary/10 text-secondary font-bold text-[11px] hover:bg-secondary/20 cursor-pointer"
                  >
                    Office → Home
                  </button>
                </div>
              ) : (
                <span className="text-[11px] text-on-surface-variant">
                  Save Home &amp; Office in Commute Preferences for 1-tap fill
                </span>
              )}
              {onNavigateToPreferences && (
                <button
                  type="button"
                  onClick={onNavigateToPreferences}
                  className="text-[11px] font-semibold text-secondary hover:underline cursor-pointer"
                >
                  {commutePlan.hasSavedRoute ? 'Edit Prefs' : 'Configure'}
                </button>
              )}
            </div>

            {/* Pickup Origin */}
            <div className="relative">
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold text-on-surface-variant">
                  Pickup (A){' '}
                  {originCoord && (
                    <span className="font-mono text-primary">
                      · {originCoord.lat.toFixed(4)}, {originCoord.lng.toFixed(4)}
                    </span>
                  )}
                </span>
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
                type="text"
                value={originQuery}
                onChange={(e) => handleSearchInput('origin', e.target.value)}
                placeholder="Tap 'Use My GPS', search street/area, or tap map..."
                className="w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-3 py-2 font-medium text-on-surface outline-none"
              />
              {originResults.length > 0 && (
                <div className="absolute top-full left-0 right-0 z-30 mt-1 bg-white border border-outline-variant/40 rounded-xl shadow-lg max-h-36 overflow-y-auto">
                  {originResults.map((item, idx) => (
                    <button
                      key={`rm-orig-${idx}`}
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
            <div className="relative">
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold text-on-surface-variant">
                  Destination (B){' '}
                  {destCoord && (
                    <span className="font-mono text-error">
                      · {destCoord.lat.toFixed(4)}, {destCoord.lng.toFixed(4)}
                    </span>
                  )}
                </span>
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
                type="text"
                value={destQuery}
                onChange={(e) => handleSearchInput('destination', e.target.value)}
                placeholder="Search destination street/office or tap map below..."
                className="w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-3 py-2 font-medium text-on-surface outline-none"
              />
              {destResults.length > 0 && (
                <div className="absolute top-full left-0 right-0 z-30 mt-1 bg-white border border-outline-variant/40 rounded-xl shadow-lg max-h-36 overflow-y-auto">
                  {destResults.map((item, idx) => (
                    <button
                      key={`rm-dest-${idx}`}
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
              <>
                <label className="block">
                  <span className="font-semibold text-on-surface-variant">
                    Your Vehicle Model &amp; Plate
                  </span>
                  <input
                    type="text"
                    required
                    value={vehicleInput}
                    onChange={(e) => setVehicleInput(e.target.value)}
                    placeholder="Enter your vehicle model & registration plate"
                    className="mt-1 w-full rounded-xl border border-outline-variant/40 bg-surface-container-low px-3 py-2 font-medium text-on-surface"
                  />
                </label>

                <RideCarbonSplitCard
                  distanceKm={routeDistanceKm}
                  seats={seats}
                  fuelType={fuelType}
                  onChangeFuelType={setFuelType}
                />
              </>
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
                  : 'Computing OSM Road Overlap...'
                : activeTab === 'find'
                  ? 'Search Ranked Corridor Matches'
                  : 'Publish Carpool Ride Offer'}
            </button>
          </form>
        )}
      </div>

      {/* Interactive Real Road-Network Map & Tap-to-Pin Selector */}
      <div className="space-y-1.5">
        {activeTab !== 'my-rides' && (
          <div className="flex items-center justify-between text-[11px] px-0.5">
            <div className="flex items-center gap-1.5">
              <span className="text-on-surface-variant font-semibold">Tap map to set:</span>
              <button
                type="button"
                onClick={() => setMapPickTarget('origin')}
                className={`px-2.5 py-0.5 rounded-full font-bold cursor-pointer ${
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
                className={`px-2.5 py-0.5 rounded-full font-bold cursor-pointer ${
                  mapPickTarget === 'destination'
                    ? 'bg-error text-on-error'
                    : 'bg-surface-container-high text-on-surface-variant'
                }`}
              >
                Destination (B)
              </button>
            </div>
            {selectedPreviewPath.length >= 2 && (
              <span className="text-primary font-bold">{selectedPreviewPath.length} road pts</span>
            )}
          </div>
        )}

        <SharedRouteMap
          routePolyline={selectedPreviewPath}
          markers={previewMarkers}
          onMapClick={activeTab !== 'my-rides' ? handleMapClick : undefined}
          heightClass="h-52"
        />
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
                  No published ride offer was within 2,500m detour for your selected coordinates. You can join an open ride offer below!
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
                            from: m.originName || 'Pickup',
                            to: m.destinationName || 'Destination',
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
                              <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-extrabold">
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
                  Switch to <strong>Publish Ride</strong> to publish a ride from your real GPS location!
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
                            <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-600 text-white">
                              LIVE · EN ROUTE
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-semibold text-on-surface mt-1">
                          {offer.originName} → {offer.destinationName}
                        </p>
                        <p className="text-[11px] text-on-surface-variant mt-0.5">
                          {offer.vehicle} · Departs {offer.timeWindowStart || '08:00'}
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
                            <span>{isLive ? 'Open Live Nav' : 'Start Ride & Share GPS'}</span>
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
          {/* Section A: Rides I Published (Shown in Driver/Host or standalone mode) */}
          {roleMode !== 'passenger' && (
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
                            ? 'bg-emerald-600 text-white'
                            : isCompleted
                              ? 'bg-slate-200 text-slate-700'
                              : 'bg-secondary-fixed text-on-secondary-fixed'
                        }`}
                      >
                        {isLive ? 'Live · Real GPS' : offer.tripStatus || 'scheduled'}
                      </span>
                    </div>

                    <div className="bg-surface-container-low p-2.5 rounded-xl space-y-1.5">
                      <span className="text-[10px] font-bold uppercase text-on-surface-variant block">
                        Matched Passengers ({offer.matchedRiders?.length || 0})
                      </span>
                      {!offer.matchedRiders || offer.matchedRiders.length === 0 ? (
                        <p className="text-xs text-on-surface-variant">
                          Waiting for colleagues to match — start the ride anytime to broadcast your real GPS location.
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
                                ? 'Open Live Navigation (Real GPS)'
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
          )}

          {/* Section B: Rides I Joined (Shown in Passenger or standalone mode) */}
          {roleMode !== 'driver' && (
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
                            <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-extrabold">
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
                          {isLive ? 'View Rider Live Location Now' : 'Open Live Tracking Map'}
                        </span>
                      </button>
                    )}
                  </div>
                );
              })
            )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
