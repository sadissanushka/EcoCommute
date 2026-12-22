import React, { useState, useEffect } from 'react';
import { User, getFriendlyFirstName, MyBooking, ShuttleTrip } from '../types';
import { bookingApi, safetyApi, walletApi } from '../api/client';
import { SharedRouteMap, MapCoordinate } from '../components/SharedRouteMap';

interface HomeProps {
  user: User | null;
  onNavigateToBook: () => void;
  onNavigateToTracking: (tripId: number) => void;
  onNavigateToWallet: () => void;
  onNavigateToSos: () => void;
  onNavigateToPass: () => void;
  onNavigateToDriver?: () => void;
}

export const Home: React.FC<HomeProps> = ({
  user,
  onNavigateToBook,
  onNavigateToTracking,
  onNavigateToWallet,
  onNavigateToPass,
  onNavigateToDriver,
}) => {
  const firstName = getFriendlyFirstName(user?.fullName);

  const [co2SavedKg, setCo2SavedKg] = useState<number>(0);
  const [balanceLkr, setBalanceLkr] = useState<number>(0);
  const [upcomingBooking, setUpcomingBooking] = useState<MyBooking | null>(null);
  const [nextScheduledTrip, setNextScheduledTrip] = useState<ShuttleTrip | null>(null);
  const [corridorPath, setCorridorPath] = useState<MapCoordinate[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    let isMounted = true;

    async function loadHomeData() {
      try {
        const [walletData, bookings, trips] = await Promise.all([
          walletApi.getBalance().catch(() => null),
          bookingApi.getMyBookings().catch(() => [] as MyBooking[]),
          bookingApi.getTrips().catch(() => [] as ShuttleTrip[]),
        ]);

        if (!isMounted) return;

        if (walletData) {
          setBalanceLkr(walletData.balanceLkr ?? 0);
          setCo2SavedKg(walletData.co2SavedKg ?? 0);
        }

        let resolvedTripId: number | null = null;
        if (bookings && bookings.length > 0) {
          const active = bookings.find(
            (b) => b.status === 'confirmed' || b.status === 'boarded'
          );
          const chosen = active || bookings[0];
          setUpcomingBooking(chosen);
          resolvedTripId = chosen.tripId;
        } else if (trips && trips.length > 0) {
          resolvedTripId = trips[0].id;
        }

        if (trips && trips.length > 0) {
          setNextScheduledTrip(trips[0]);
        }

        if (resolvedTripId !== null) {
          const coords = await safetyApi.getCorridor(resolvedTripId).catch(() => []);
          if (isMounted && Array.isArray(coords) && coords.length > 0) {
            setCorridorPath(coords);
          }
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadHomeData();

    return () => {
      isMounted = false;
    };
  }, []);

  const formatDeparture = (dateStr?: string) => {
    if (!dateStr) return 'No scheduled departure';
    try {
      const d = new Date(dateStr);
      return `${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
    } catch {
      return 'Schedule unavailable';
    }
  };

  const targetTripId = upcomingBooking?.tripId || nextScheduledTrip?.id || 0;
  const originDisplay = upcomingBooking?.originName || nextScheduledTrip?.originName || 'Choose pickup stop';
  const destDisplay = upcomingBooking?.destinationName || nextScheduledTrip?.destinationName || 'Browse shuttles';
  const routeNameDisplay = upcomingBooking?.routeName || nextScheduledTrip?.routeName || 'No active trip selected';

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
              <span className="font-mono font-semibold text-primary font-tabular">{co2SavedKg.toFixed(1)} kg</span>{' '}
              CO₂ avoided this month on shared transit.
            </span>
          </p>
        )}
      </section>

      {/* Next Ride Spotlight */}
      {loading ? (
        <div
          className="bg-primary-container rounded-2xl p-4 shadow-md h-44 flex flex-col justify-between animate-pulse"
          aria-label="Loading next shuttle"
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
          onClick={() => onNavigateToTracking(targetTripId)}
          className="w-full text-left bg-primary-container rounded-2xl p-4 shadow-md text-on-primary-container border border-primary/20 transition-colors hover:bg-primary active:scale-[0.99] cursor-pointer"
        >
          <div className="flex flex-col gap-3">
            <div className="flex justify-between items-start gap-3">
              <div className="min-w-0">
                <span className="text-xs font-medium text-on-primary-container/85">
                  {upcomingBooking ? 'Confirmed commute' : 'Next shuttle'}
                </span>
                <div className="font-display font-tabular text-xl font-bold mt-0.5 leading-snug tracking-tight">
                  {formatDeparture(upcomingBooking?.departAt || nextScheduledTrip?.departAt)}
                </div>
              </div>
              <div className="bg-surface-container-lowest/20 p-2 rounded-xl shrink-0">
                <span className="material-symbols-outlined text-on-primary-container text-[22px]">
                  directions_bus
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
                <span>Track shuttle</span>
                <span className="material-symbols-outlined text-[15px]">radar</span>
              </span>
            </div>
          </div>
        </button>
      )}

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

      {/* Primary Quick Actions */}
      <section className="grid grid-cols-2 gap-3" aria-label="Quick actions">
        <button
          type="button"
          onClick={onNavigateToBook}
          className="text-left bg-surface-container-low p-3.5 rounded-xl flex flex-col gap-2.5 border border-outline-variant/25 hover:bg-surface-container-high active:scale-[0.98] transition-colors cursor-pointer"
        >
          <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center text-primary">
            <span className="material-symbols-outlined text-[20px]">add_circle</span>
          </div>
          <div>
            <div className="text-sm font-semibold text-on-surface">Book shuttle</div>
            <div className="text-xs text-on-surface-variant">Reserve a seat</div>
          </div>
        </button>

        <button
          type="button"
          onClick={onNavigateToWallet}
          className="text-left bg-surface-container-low p-3.5 rounded-xl flex flex-col gap-2.5 border border-outline-variant/25 hover:bg-surface-container-high active:scale-[0.98] transition-colors cursor-pointer"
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
                Publish rides, board passengers & start navigation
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
        onClick={() => onNavigateToTracking(targetTripId)}
        className="w-full text-left rounded-2xl overflow-hidden shadow-sm border border-outline-variant/25 cursor-pointer bg-surface-container-lowest hover:border-primary/40 transition-colors"
      >
        <div className="relative h-44 w-full pointer-events-none">
          <SharedRouteMap
            routePolyline={corridorPath}
            markers={
              corridorPath.length >= 2
                ? [
                    { lat: corridorPath[0].lat, lng: corridorPath[0].lng, label: originDisplay, color: '#15803d' },
                    {
                      lat: corridorPath[corridorPath.length - 1].lat,
                      lng: corridorPath[corridorPath.length - 1].lng,
                      label: destDisplay,
                      color: '#005db7',
                    },
                  ]
                : []
            }
            heightClass="h-44"
          />
        </div>
        <div className="px-3.5 py-2.5 bg-surface-container-lowest border-t border-outline-variant/20 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="text-xs font-medium text-primary block">
              Live shuttle location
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
