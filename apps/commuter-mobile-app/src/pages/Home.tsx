import React, { useState, useEffect } from 'react';
import { User, getFriendlyFirstName, MyBooking, ShuttleTrip } from '../types';
import {
  bookingApi,
  routingApi,
  safetyApi,
  walletApi,
  RideMatchItem,
  RideOfferItem,
} from '../api/client';
import { SharedRouteMap, MapCoordinate } from '../components/SharedRouteMap';
import { resolveActiveCommutePlan } from '../utils/commutePreferences';

interface HomeProps {
  user: User | null;
  onNavigateToBook: () => void;
  onNavigateToCarpool: () => void;
  onOpenPublishModal: () => void;
  onNavigateToTracking: (tripId: number, kind?: 'shuttle' | 'carpool') => void;
  onNavigateToDriverNav?: (tripId: number) => void;
  onNavigateToWallet: () => void;
  onNavigateToSos: () => void;
  onNavigateToPass: () => void;
  onNavigateToPreferences?: () => void;
  onNavigateToDriver?: () => void;
}

export const Home: React.FC<HomeProps> = ({
  user,
  onNavigateToBook,
  onNavigateToCarpool,
  onOpenPublishModal,
  onNavigateToTracking,
  onNavigateToDriverNav,
  onNavigateToWallet,
  onNavigateToPass,
  onNavigateToPreferences,
  onNavigateToDriver,
}) => {
  const firstName = getFriendlyFirstName(user?.fullName);
  const currentUserId = String(user?.id || '');
  const commutePlan = React.useMemo(
    () => resolveActiveCommutePlan(user?.preferences),
    [user?.preferences]
  );

  const [co2SavedKg, setCo2SavedKg] = useState<number>(0);
  const [balanceLkr, setBalanceLkr] = useState<number>(0);
  const [upcomingBooking, setUpcomingBooking] = useState<MyBooking | null>(null);
  const [activeCarpoolMatch, setActiveCarpoolMatch] = useState<RideMatchItem | null>(null);
  const [myActiveOffer, setMyActiveOffer] = useState<RideOfferItem | null>(null);
  const [nextScheduledTrip, setNextScheduledTrip] = useState<ShuttleTrip | null>(null);
  const [corridorPath, setCorridorPath] = useState<MapCoordinate[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    let isMounted = true;

    async function loadHomeData() {
      try {
        const [walletData, bookings, trips, ridesData] = await Promise.all([
          walletApi.getBalance().catch(() => null),
          bookingApi.getMyBookings().catch(() => [] as MyBooking[]),
          bookingApi.getTrips().catch(() => [] as ShuttleTrip[]),
          routingApi.getRides().catch(() => ({ offers: [], requests: [], myOffers: [], myMatches: [] })),
        ]);

        if (!isMounted) return;

        if (walletData) {
          setBalanceLkr(walletData.balanceLkr ?? 0);
          setCo2SavedKg(walletData.co2SavedKg ?? 0);
        }

        const passengerMatches = (ridesData.myMatches || []).filter(
          (m) => String(m.riderUserId) === currentUserId && m.tripStatus !== 'completed'
        );
        const livePassengerMatch =
          passengerMatches.find((m) => m.tripStatus === 'in_progress') || passengerMatches[0] || null;
        setActiveCarpoolMatch(livePassengerMatch);

        const openMyOffer =
          (ridesData.myOffers || []).find((o) => o.tripStatus === 'in_progress') ||
          (ridesData.myOffers || []).find((o) => o.tripStatus !== 'completed') ||
          null;
        setMyActiveOffer(openMyOffer);

        let resolvedTripId: number | null = null;
        if (livePassengerMatch?.tripId) {
          resolvedTripId = livePassengerMatch.tripId;
        }

        if (bookings && bookings.length > 0) {
          const active = bookings.find(
            (b) => b.status === 'confirmed' || b.status === 'boarded'
          );
          const chosen = active || bookings[0];
          setUpcomingBooking(chosen);
          if (!resolvedTripId) {
            resolvedTripId = chosen.tripId;
          }
        } else if (!resolvedTripId && trips && trips.length > 0) {
          resolvedTripId = trips[0].id;
        }

        if (trips && trips.length > 0) {
          setNextScheduledTrip(trips[0]);
        }

        if (resolvedTripId !== null) {
          const coords = await safetyApi.getCorridor(resolvedTripId, livePassengerMatch?.tripId ? 'core' : 'shuttle').catch(() => []);
          if (isMounted && Array.isArray(coords) && coords.length > 0) {
            setCorridorPath(coords);
          } else if (
            isMounted &&
            livePassengerMatch?.plannedPath &&
            livePassengerMatch.plannedPath.length >= 2
          ) {
            setCorridorPath(livePassengerMatch.plannedPath);
          }
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadHomeData();
    const poll = setInterval(loadHomeData, 6000);
    return () => {
      isMounted = false;
      clearInterval(poll);
    };
  }, [currentUserId]);

  const formatDeparture = (dateStr?: string) => {
    if (!dateStr) return 'Scheduled today';
    try {
      const d = new Date(dateStr);
      if (Number.isNaN(d.getTime())) return dateStr;
      return `${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
    } catch {
      return dateStr;
    }
  };

  const targetTripId =
    activeCarpoolMatch?.tripId || upcomingBooking?.tripId || nextScheduledTrip?.id || 0;
  const originDisplay =
    activeCarpoolMatch?.riderOriginName ||
    activeCarpoolMatch?.originName ||
    upcomingBooking?.originName ||
    nextScheduledTrip?.originName ||
    'Choose pickup stop';
  const destDisplay =
    activeCarpoolMatch?.riderDestinationName ||
    activeCarpoolMatch?.destinationName ||
    upcomingBooking?.destinationName ||
    nextScheduledTrip?.destinationName ||
    'Browse shuttles';
  const routeNameDisplay = activeCarpoolMatch
    ? `Carpool with ${activeCarpoolMatch.driverName || 'Colleague'}`
    : upcomingBooking?.routeName || nextScheduledTrip?.routeName || 'No active trip selected';

  const isCarpoolLive = activeCarpoolMatch?.tripStatus === 'in_progress';

  return (
    <div className="flex flex-col w-full max-w-md mx-auto px-4 pb-24 gap-4 font-sans">
      {/* Greeting */}
      <section className="mt-2 flex flex-col gap-1">
        <h1 className="font-display text-2xl font-bold text-on-surface tracking-tight">
          Hello, {firstName}
        </h1>
        {loading ? (
          <div className="h-4 w-56 rounded bg-surface-container-high animate-pulse" aria-hidden="true" />
        ) : (
          <p className="text-xs text-on-surface-variant flex items-center gap-1.5">
            <span className="material-symbols-outlined text-primary text-[18px]">eco</span>
            <span>
              <span className="font-mono font-semibold text-primary font-tabular">
                {co2SavedKg.toFixed(1)} kg
              </span>{' '}
              CO₂ avoided this month on shared transit.
            </span>
          </p>
        )}
      </section>

      {/* Active Published Carpool Banner for Ride Host */}
      {myActiveOffer && myActiveOffer.tripId && (
        <div className="bg-surface-container-lowest border border-primary/35 rounded-2xl p-3.5 shadow-sm flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                {myActiveOffer.tripStatus === 'in_progress' ? 'Your Ride Is Live' : 'Your Published Ride'}
              </span>
              <span className="text-[11px] text-on-surface-variant font-medium">
                {myActiveOffer.matchedRiders?.length || 0} matched
              </span>
            </div>
            <p className="text-xs font-bold text-on-surface truncate mt-1">
              {myActiveOffer.originName} → {myActiveOffer.destinationName}
            </p>
          </div>
          <button
            type="button"
            onClick={async () => {
              if (myActiveOffer.tripStatus !== 'in_progress') {
                await routingApi
                  .updateCarpoolTripStatus(myActiveOffer.tripId!, 'in_progress')
                  .catch(() => {});
              }
              onNavigateToDriverNav?.(myActiveOffer.tripId!);
            }}
            className="px-3 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold shrink-0 cursor-pointer flex items-center gap-1"
          >
            <span className="material-symbols-outlined text-[15px]">navigation</span>
            <span>{myActiveOffer.tripStatus === 'in_progress' ? 'Live Nav' : 'Start Ride'}</span>
          </button>
        </div>
      )}

      {/* Next Ride / Active Carpool Spotlight */}
      {loading ? (
        <div
          className="bg-primary-container rounded-2xl p-4 shadow-md h-44 flex flex-col justify-between animate-pulse"
          aria-label="Loading next commute"
        >
          <div className="space-y-2">
            <div className="h-3 w-28 rounded bg-on-primary-container/25" />
            <div className="h-6 w-44 rounded bg-on-primary-container/30" />
          </div>
          <div className="space-y-2">
            <div className="h-3 w-48 rounded bg-on-primary-container/25" />
            <div className="h-3 w-36 rounded bg-on-primary-container/25" />
          </div>
          <div className="h-7 w-28 rounded-full bg-on-primary-container/30 self-end" />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onNavigateToTracking(targetTripId, activeCarpoolMatch?.tripId ? 'carpool' : 'shuttle')}
          className="w-full text-left bg-primary-container rounded-2xl p-4 shadow-md text-on-primary-container border border-primary/20 transition-colors hover:bg-primary active:scale-[0.99] cursor-pointer"
        >
          <div className="flex flex-col gap-3">
            <div className="flex justify-between items-start gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-on-primary-container/85">
                    {activeCarpoolMatch
                      ? 'Matched Carpool Ride'
                      : upcomingBooking
                        ? 'Confirmed commute'
                        : 'Next shuttle'}
                  </span>
                  {isCarpoolLive && (
                    <span className="px-2 py-0.5 rounded-full bg-white text-emerald-800 text-[10px] font-extrabold">
                      RIDER STARTED · LIVE
                    </span>
                  )}
                </div>
                <div className="font-display font-tabular text-xl font-bold mt-0.5 leading-snug tracking-tight">
                  {activeCarpoolMatch
                    ? isCarpoolLive
                      ? 'En Route Now · Live GPS'
                      : activeCarpoolMatch.timeWindowStart || 'Confirmed Match'
                    : formatDeparture(upcomingBooking?.departAt || nextScheduledTrip?.departAt)}
                </div>
              </div>
              <div className="bg-surface-container-lowest/20 p-2 rounded-xl shrink-0">
                <span className="material-symbols-outlined text-on-primary-container text-[22px]">
                  {activeCarpoolMatch ? 'directions_car' : 'directions_bus'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <div className="flex flex-col items-center shrink-0" aria-hidden="true">
                <div className="w-2.5 h-2.5 rounded-full bg-on-primary-container" />
                <div className="w-0.5 h-6 bg-on-primary-container/35 my-0.5" />
                <div className="w-2.5 h-2.5 rounded-full border-2 border-on-primary-container" />
              </div>
              <div className="flex flex-col gap-2 flex-1 min-w-0">
                <div className="text-xs font-medium leading-none truncate">{originDisplay}</div>
                <div className="text-xs font-bold leading-none truncate">{destDisplay}</div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 mt-1 pt-2.5 border-t border-on-primary-container/20">
              <span className="text-xs font-medium text-on-primary-container/90 truncate">
                {routeNameDisplay}
              </span>
              <span className="bg-surface-container-lowest text-primary px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1 shrink-0 shadow-sm">
                <span>{activeCarpoolMatch ? 'See rider location' : 'Track shuttle'}</span>
                <span className="material-symbols-outlined text-[15px]">radar</span>
              </span>
            </div>
          </div>
        </button>
      )}

      {/* Saved Daily Commute Plan (Driven by Commute Preferences) */}
      <section className="bg-surface-container-lowest border border-outline-variant/30 rounded-2xl p-3.5 shadow-sm flex flex-col gap-2.5">
        {commutePlan.hasSavedRoute ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                  {commutePlan.transitMode === 'carpool'
                    ? 'Colleague Carpool'
                    : commutePlan.transitMode === 'multimodal'
                      ? 'Multi-Modal Express'
                      : 'Corporate Shuttle'}
                </span>
                <span className="text-[11px] font-semibold text-on-surface-variant">
                  {commutePlan.direction === 'to_office' ? 'Morning' : 'Evening'} ·{' '}
                  {commutePlan.targetTime12}
                </span>
              </div>
              {onNavigateToPreferences && (
                <button
                  type="button"
                  onClick={onNavigateToPreferences}
                  className="text-[11px] font-semibold text-secondary hover:underline cursor-pointer shrink-0"
                >
                  Edit
                </button>
              )}
            </div>

            <div className="text-xs font-bold text-on-surface truncate">
              {commutePlan.originName} → {commutePlan.destinationName}
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[11px] text-on-surface-variant truncate">
                {commutePlan.isScheduledToday
                  ? `Scheduled today (${commutePlan.commuteDays.join(', ')})`
                  : `Next commute: ${commutePlan.nextDateIso}`}
              </span>

              {commutePlan.transitMode === 'carpool' ? (
                <button
                  type="button"
                  onClick={onNavigateToCarpool}
                  className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold cursor-pointer flex items-center gap-1 shrink-0"
                >
                  <span className="material-symbols-outlined text-[15px]">diversity_3</span>
                  <span>Match Carpool</span>
                </button>
              ) : commutePlan.transitMode === 'multimodal' ? (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={onNavigateToBook}
                    className="px-2.5 py-1.5 rounded-xl bg-primary text-on-primary text-[11px] font-bold cursor-pointer"
                  >
                    Shuttle
                  </button>
                  <button
                    type="button"
                    onClick={onNavigateToCarpool}
                    className="px-2.5 py-1.5 rounded-xl bg-secondary/15 text-secondary text-[11px] font-bold cursor-pointer"
                  >
                    Feeder
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={onNavigateToBook}
                  className="px-3 py-1.5 rounded-xl bg-primary text-on-primary text-xs font-bold cursor-pointer flex items-center gap-1 shrink-0"
                >
                  <span className="material-symbols-outlined text-[15px]">directions_bus</span>
                  <span>Find Shuttle</span>
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-bold text-on-surface">Set Up Your Daily Commute</div>
              <p className="text-[11px] text-on-surface-variant mt-0.5">
                Save real Home &amp; Office GPS pins, schedule &amp; proximity alerts for 1-tap rides.
              </p>
            </div>
            {onNavigateToPreferences && (
              <button
                type="button"
                onClick={onNavigateToPreferences}
                className="px-3 py-2 rounded-xl bg-primary/10 text-primary text-xs font-bold shrink-0 cursor-pointer hover:bg-primary/20 transition-colors"
              >
                Configure
              </button>
            )}
          </div>
        )}
      </section>

      {user?.preferences?.notifications?.ecoSummaries && !loading && (
        <section className="bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-emerald-950">
          <div className="flex items-center gap-2 min-w-0">
            <span className="material-symbols-outlined text-emerald-700 text-[18px] shrink-0">
              forest
            </span>
            <span className="font-medium truncate">
              ESG Digest: <strong>{co2SavedKg.toFixed(1)} kg CO₂</strong> saved (~
              {Math.max(1, Math.round(co2SavedKg / 0.06))} tree-days)
            </span>
          </div>
          <button
            type="button"
            onClick={onNavigateToWallet}
            className="text-[11px] font-bold text-emerald-800 underline shrink-0 cursor-pointer"
          >
            ESG Ledger
          </button>
        </section>
      )}

      {/* Primary Quick Actions (2x2 Grid: Shuttle, Carpool Match, Publish Ride, Wallet) */}
      <section className="grid grid-cols-2 gap-3" aria-label="Quick actions">
        <button
          type="button"
          onClick={onNavigateToBook}
          className={`text-left bg-surface-container-low p-3.5 rounded-xl flex flex-col gap-2 border hover:bg-surface-container-high active:scale-[0.98] transition-colors cursor-pointer ${
            commutePlan.transitMode === 'shuttle' || commutePlan.transitMode === 'multimodal'
              ? 'border-primary/40'
              : 'border-outline-variant/25'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center text-primary">
              <span className="material-symbols-outlined text-[20px]">directions_bus</span>
            </div>
            {(commutePlan.transitMode === 'shuttle' || commutePlan.transitMode === 'multimodal') && (
              <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                Preferred
              </span>
            )}
          </div>
          <div>
            <div className="text-sm font-semibold text-on-surface">Find shuttle</div>
            <div className="text-xs text-on-surface-variant">Route map &amp; seats</div>
          </div>
        </button>

        <button
          type="button"
          onClick={onNavigateToCarpool}
          className={`text-left bg-surface-container-low p-3.5 rounded-xl flex flex-col gap-2 border hover:bg-surface-container-high active:scale-[0.98] transition-colors cursor-pointer ${
            commutePlan.transitMode === 'carpool' || commutePlan.transitMode === 'multimodal'
              ? 'border-secondary/40'
              : 'border-outline-variant/25'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="w-9 h-9 rounded-full bg-secondary/10 flex items-center justify-center text-secondary">
              <span className="material-symbols-outlined text-[20px]">diversity_3</span>
            </div>
            {(commutePlan.transitMode === 'carpool' || commutePlan.transitMode === 'multimodal') && (
              <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-secondary/10 text-secondary">
                Preferred
              </span>
            )}
          </div>
          <div>
            <div className="text-sm font-semibold text-on-surface">Carpool match</div>
            <div className="text-xs text-on-surface-variant">Find or join rides</div>
          </div>
        </button>

        <button
          type="button"
          onClick={onOpenPublishModal}
          className="text-left bg-surface-container-low p-3.5 rounded-xl flex flex-col gap-2 border border-outline-variant/25 hover:bg-surface-container-high active:scale-[0.98] transition-colors cursor-pointer"
        >
          <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center text-primary">
            <span className="material-symbols-outlined text-[20px]">add_road</span>
          </div>
          <div>
            <div className="text-sm font-semibold text-on-surface">Publish a ride</div>
            <div className="text-xs text-on-surface-variant">Offer carpool seats</div>
          </div>
        </button>

        <button
          type="button"
          onClick={onNavigateToWallet}
          className="text-left bg-surface-container-low p-3.5 rounded-xl flex flex-col gap-2 border border-outline-variant/25 hover:bg-surface-container-high active:scale-[0.98] transition-colors cursor-pointer"
        >
          <div className="w-9 h-9 rounded-full bg-secondary/10 flex items-center justify-center text-secondary">
            <span className="material-symbols-outlined text-[20px]">account_balance_wallet</span>
          </div>
          <div>
            <div className="text-sm font-semibold text-on-surface">Wallet</div>
            {loading ? (
              <div className="h-3.5 w-20 mt-1 rounded bg-surface-container-high animate-pulse" aria-hidden="true" />
            ) : (
              <div className="text-xs text-on-surface-variant font-mono font-tabular">
                LKR {balanceLkr.toFixed(2)}
              </div>
            )}
          </div>
        </button>
      </section>

      {/* Corporate Commute Pass */}
      <button
        type="button"
        onClick={onNavigateToPass}
        className="w-full text-left bg-surface-container-lowest border border-outline-variant/30 p-3.5 rounded-xl flex items-center justify-between gap-3 shadow-sm cursor-pointer hover:bg-surface-container-low active:scale-[0.99] transition-colors"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary shrink-0">
            <span className="material-symbols-outlined text-[20px]">badge</span>
          </div>
          <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-on-surface">Commute pass</span>
              <span className="bg-primary-fixed text-on-primary-fixed text-[11px] font-semibold px-2 py-0.5 rounded-full">
                Verified employee
              </span>
            </div>
            <span className="text-xs text-on-surface-variant truncate">
              {user?.companyName ? `${user.companyName} · QR boarding pass` : 'Digital QR boarding pass'}
            </span>
          </div>
        </div>
        <span className="material-symbols-outlined text-outline text-[20px] shrink-0">
          chevron_right
        </span>
      </button>

      {/* Driver Mode (Driver & Admin only) */}
      {onNavigateToDriver && (user?.role === 'driver' || user?.role === 'admin') && (
        <button
          type="button"
          onClick={onNavigateToDriver}
          className="w-full text-left bg-surface-container-lowest border border-outline-variant/30 p-3.5 rounded-xl flex items-center justify-between gap-3 shadow-sm cursor-pointer hover:bg-surface-container-low active:scale-[0.99] transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-full bg-secondary/10 flex items-center justify-center text-secondary shrink-0">
              <span className="material-symbols-outlined text-[20px]">directions_car</span>
            </div>
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-semibold text-on-surface">Driver dashboard</span>
                <span className="bg-secondary-fixed text-on-secondary-fixed text-[11px] font-semibold px-2 py-0.5 rounded-full">
                  Driver tools
                </span>
              </div>
              <span className="text-xs text-on-surface-variant truncate">
                Publish rides, board passengers &amp; start navigation
              </span>
            </div>
          </div>
          <span className="material-symbols-outlined text-outline text-[20px] shrink-0">
            chevron_right
          </span>
        </button>
      )}

      {/* Live Map Preview */}
      <button
        type="button"
        onClick={() => onNavigateToTracking(targetTripId, activeCarpoolMatch?.tripId ? 'carpool' : 'shuttle')}
        className="relative z-0 isolate w-full text-left rounded-2xl overflow-hidden shadow-sm border border-outline-variant/25 cursor-pointer bg-surface-container-lowest hover:border-primary/40 transition-colors"
      >
        <div className="relative z-0 isolate h-44 w-full overflow-hidden pointer-events-none">
          <SharedRouteMap
            routePolyline={corridorPath}
            markers={
              corridorPath.length >= 2
                ? [
                    {
                      lat: corridorPath[0].lat,
                      lng: corridorPath[0].lng,
                      label: 'A',
                      title: originDisplay,
                      color: '#15803d',
                    },
                    {
                      lat: corridorPath[corridorPath.length - 1].lat,
                      lng: corridorPath[corridorPath.length - 1].lng,
                      label: 'B',
                      title: destDisplay,
                      color: '#ba1a1a',
                    },
                  ]
                : []
            }
            heightClass="h-44"
            roundedClass="rounded-none"
          />
        </div>
        <div className="px-3.5 py-2.5 bg-surface-container-lowest border-t border-outline-variant/20 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="text-xs font-medium text-primary block">
              {activeCarpoolMatch ? 'Live carpool route' : 'Live shuttle route'}
            </span>
            <div className="text-sm font-semibold text-on-surface truncate">{routeNameDisplay}</div>
          </div>
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-secondary shrink-0">
            Open map <span className="material-symbols-outlined text-[15px]">arrow_forward</span>
          </span>
        </div>
      </button>
    </div>
  );
};
