import React, { useState, useEffect, useCallback } from 'react';
import { walletApi, bookingApi, routingApi, RideOfferItem } from '../api/client';
import { ShuttleTrip } from '../types';

interface DriverDashboardProps {
  embedded?: boolean;
  onPublishClick?: () => void;
  onStartRideClick?: (tripId?: number) => void;
  onScanPassClick?: (tripId?: number) => void;
  onNavigationClick?: (tripId?: number) => void;
}

export const DriverDashboard: React.FC<DriverDashboardProps> = ({
  embedded = false,
  onPublishClick,
  onStartRideClick,
  onScanPassClick,
  onNavigationClick,
}) => {
  const [reimbursementLkr, setReimbursementLkr] = useState<number>(0);
  const [co2SavedKg, setCo2SavedKg] = useState<number>(0);
  const [trips, setTrips] = useState<ShuttleTrip[]>([]);
  const [myCarpoolOffers, setMyCarpoolOffers] = useState<RideOfferItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [selectedTripId, setSelectedTripId] = useState<number | undefined>(undefined);
  const [startingCarpoolTripId, setStartingCarpoolTripId] = useState<number | null>(null);

  const loadDriverData = useCallback(async () => {
    try {
      const [wallet, assignedTrips, ridesData] = await Promise.all([
        walletApi.getBalance().catch(() => null),
        bookingApi.getTrips({ driverId: 'me' }).catch(() => [] as ShuttleTrip[]),
        routingApi.getRides().catch(() => ({ offers: [], requests: [], myOffers: [], myMatches: [] })),
      ]);

      if (wallet) {
        setReimbursementLkr(wallet.balanceLkr || 0.0);
        setCo2SavedKg(wallet.co2SavedKg || 0.0);
      }

      setMyCarpoolOffers(ridesData.myOffers || []);

      if (assignedTrips && assignedTrips.length > 0) {
        setTrips(assignedTrips.slice(0, 6));
        setSelectedTripId((prev) => prev ?? assignedTrips[0].id);
      } else {
        setTrips([]);
        if (ridesData.myOffers?.[0]?.tripId) {
          setSelectedTripId((prev) => prev ?? ridesData.myOffers[0].tripId);
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDriverData();
    const onRidesUpdated = () => loadDriverData();
    window.addEventListener('ecocommute:rides-updated', onRidesUpdated);
    return () => window.removeEventListener('ecocommute:rides-updated', onRidesUpdated);
  }, [loadDriverData]);

  const handleStartCarpoolOffer = async (offer: RideOfferItem) => {
    if (!offer.tripId) return;
    try {
      setStartingCarpoolTripId(offer.tripId);
      if (offer.tripStatus !== 'in_progress') {
        await routingApi.updateCarpoolTripStatus(offer.tripId, 'in_progress');
      }
      await loadDriverData();
      onNavigationClick?.(offer.tripId);
    } finally {
      setStartingCarpoolTripId(null);
    }
  };

  return (
    <div className="flex flex-col w-full max-w-md mx-auto px-4 pb-28 font-sans text-on-surface">
      {/* Header Stats Section */}
      <div className={embedded ? 'pt-1 pb-3' : 'py-3'}>
        {!embedded && (
          <div className="flex items-center justify-between mb-3">
            <div>
              <h1 className="text-2xl font-bold text-on-surface">Driver Dashboard</h1>
              <p className="text-xs text-on-surface-variant font-medium">
                Manage your corporate carpool &amp; shuttle community
              </p>
            </div>
            <div className="bg-primary/10 p-2 rounded-full text-primary">
              <span className="material-symbols-outlined text-[28px]">eco</span>
            </div>
          </div>
        )}

        {/* Earnings Quick Glance Card */}
        <div className="bg-primary text-on-primary p-5 rounded-2xl shadow-lg relative overflow-hidden">
          <div className="relative z-10">
            <p className="text-xs uppercase font-semibold opacity-90 mb-1">Monthly Fuel Reimbursements</p>
            <h2 className="text-3xl font-bold tracking-tight mb-3">
              LKR{' '}
              {reimbursementLkr.toLocaleString(undefined, {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </h2>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="bg-white/20 px-3 py-1 rounded-full text-xs font-semibold">
                {trips.length} Shuttles · {myCarpoolOffers.length} Carpools
              </span>
              <span className="bg-white/20 px-3 py-1 rounded-full text-xs font-semibold">
                {co2SavedKg.toFixed(1)}kg CO₂ Saved
              </span>
            </div>
          </div>
          <svg
            className="absolute -right-4 -bottom-4 w-40 h-40 opacity-15 text-white pointer-events-none"
            fill="currentColor"
            viewBox="0 0 200 200"
          >
            <path d="M40,100 C40,40 100,40 100,40 C100,40 160,40 160,100 C160,160 100,160 100,160 C100,160 40,160 40,100"></path>
          </svg>
        </div>
      </div>

      {/* Primary Action: Publish a Ride */}
      <div className="mb-4">
        <button
          onClick={onPublishClick}
          className="w-full bg-surface-container-lowest border border-outline-variant/30 hover:bg-surface-container-low text-on-surface flex items-center justify-between p-4 rounded-2xl shadow-sm transition-all active:scale-[0.98] cursor-pointer group"
        >
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-full bg-primary flex items-center justify-center text-on-primary group-hover:scale-105 transition-transform">
              <span className="material-symbols-outlined text-[24px]">add</span>
            </div>
            <div className="text-left">
              <p className="font-bold text-sm text-on-surface">Publish a Carpool Ride</p>
              <p className="text-xs text-on-surface-variant">Share your commute and split fuel costs</p>
            </div>
          </div>
          <span className="material-symbols-outlined text-outline text-[20px] group-hover:translate-x-0.5 transition-transform">
            chevron_right
          </span>
        </button>
      </div>

      {/* Quick Access Bar: Start Ride & Scan Pass */}
      <div className="grid grid-cols-2 gap-3 mb-4">
        <button
          onClick={() => onStartRideClick?.(selectedTripId)}
          disabled={!selectedTripId}
          className="p-3.5 bg-surface-container-low border border-outline-variant/30 rounded-2xl hover:bg-surface-container-high transition-all text-left shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex flex-col gap-2"
        >
          <div className="w-9 h-9 rounded-xl bg-secondary text-on-secondary flex items-center justify-center font-bold">
            <span className="material-symbols-outlined text-[20px]">play_arrow</span>
          </div>
          <div>
            <div className="font-bold text-xs text-on-surface">Start Active Ride</div>
            <div className="text-[10px] text-on-surface-variant">Live telematics &amp; boarding gate</div>
          </div>
        </button>

        <button
          onClick={() => onScanPassClick?.(selectedTripId)}
          disabled={!selectedTripId}
          className="p-3.5 bg-surface-container-low border border-outline-variant/30 rounded-2xl hover:bg-surface-container-high transition-all text-left shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex flex-col gap-2"
        >
          <div className="w-9 h-9 rounded-xl bg-primary text-on-primary flex items-center justify-center font-bold">
            <span className="material-symbols-outlined text-[20px]">qr_code_scanner</span>
          </div>
          <div>
            <div className="font-bold text-xs text-on-surface">Scan Passenger Pass</div>
            <div className="text-[10px] text-on-surface-variant">Validate rotating QR tokens</div>
          </div>
        </button>
      </div>

      {/* Published Carpool Ride Offers */}
      {myCarpoolOffers.length > 0 && (
        <div className="space-y-3 mb-5">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-sm font-bold text-on-surface uppercase tracking-wider">
              Published Carpool Rides ({myCarpoolOffers.length})
            </h3>
            <span className="text-[11px] text-primary font-bold">Live GPS Enabled</span>
          </div>

          {myCarpoolOffers.map((offer) => {
            const isLive = offer.tripStatus === 'in_progress';
            const isDone = offer.tripStatus === 'completed';
            return (
              <div
                key={offer.id}
                className={`bg-surface-container-lowest p-4 rounded-2xl border flex flex-col gap-3 ${
                  isLive ? 'border-emerald-500 shadow-md' : 'border-outline-variant/30'
                }`}
              >
                <div className="flex justify-between items-start gap-2">
                  <div>
                    <span className="text-xs font-bold text-primary uppercase tracking-wider">
                      {offer.timeWindowStart || '08:15'} • Carpool #{offer.tripId}
                    </span>
                    <div className="flex items-center gap-2 text-[11px] text-on-surface-variant mt-0.5 font-medium">
                      <span>{offer.seatsAvailable} Seats Left</span>
                      <span>•</span>
                      <span>{offer.matchedRiders?.length || 0} Matched Rider(s)</span>
                    </div>
                  </div>
                  <span
                    className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase ${
                      isLive
                        ? 'bg-emerald-600 text-white'
                        : isDone
                          ? 'bg-slate-200 text-slate-700'
                          : 'bg-secondary-fixed text-on-secondary-fixed'
                    }`}
                  >
                    {isLive ? 'Live · En Route' : offer.tripStatus || 'scheduled'}
                  </span>
                </div>

                <div className="text-xs font-bold text-on-surface">
                  {offer.originName} → {offer.destinationName}
                </div>

                {offer.matchedRiders && offer.matchedRiders.length > 0 && (
                  <div className="text-[11px] bg-surface-container-low px-3 py-2 rounded-xl text-on-surface-variant">
                    Matched passengers:{' '}
                    <strong className="text-on-surface">
                      {offer.matchedRiders.map((r) => r.name).join(', ')}
                    </strong>
                  </div>
                )}

                {!isDone && offer.tripId && (
                  <button
                    type="button"
                    disabled={startingCarpoolTripId === offer.tripId}
                    onClick={() => handleStartCarpoolOffer(offer)}
                    className="w-full py-2.5 rounded-xl bg-primary text-on-primary text-xs font-bold hover:brightness-110 transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <span className="material-symbols-outlined text-[16px]">
                      {isLive ? 'navigation' : 'play_arrow'}
                    </span>
                    <span>
                      {startingCarpoolTripId === offer.tripId
                        ? 'Starting...'
                        : isLive
                          ? 'Resume Live Navigation (Sharing GPS)'
                          : 'Start Ride & Share Live Location'}
                    </span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Upcoming Assigned Shuttle Trips */}
      <div className="space-y-3 mb-4">
        <div className="flex items-center justify-between px-1">
          <h3 className="text-sm font-bold text-on-surface uppercase tracking-wider">Assigned Shuttle Trips</h3>
          <span className="text-[11px] text-primary font-bold">Real-Time Sync</span>
        </div>

        {loading ? (
          <div className="bg-surface-container-lowest p-5 rounded-2xl border border-outline-variant/30 text-center text-xs text-on-surface-variant">
            Loading assigned trips...
          </div>
        ) : trips.length > 0 ? (
          trips.map((trip) => (
            <div
              key={trip.id}
              onClick={() => setSelectedTripId(trip.id)}
              className={`bg-surface-container-lowest p-4 rounded-2xl border flex flex-col gap-3 cursor-pointer ${
                selectedTripId === trip.id ? 'border-primary' : 'border-outline-variant/30'
              }`}
            >
              <div className="flex justify-between items-start">
                <div>
                  <span className="text-xs font-bold text-primary uppercase tracking-wider">
                    {trip.departAt
                      ? new Date(trip.departAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : 'Scheduled'}{' '}
                    • {trip.routeName}
                  </span>
                  <div className="flex items-center gap-1 text-[11px] text-on-surface-variant mt-0.5 font-medium">
                    <span className="material-symbols-outlined text-[15px]">group</span>
                    <span>{trip.availableSeats} Seats Available</span>
                  </div>
                </div>
                <span className="bg-secondary-fixed text-on-secondary-fixed text-[10px] font-bold px-2 py-0.5 rounded-full uppercase">
                  {trip.status}
                </span>
              </div>

              {/* Origin -> Destination timeline */}
              <div className="relative flex flex-col gap-2 pl-4 before:content-[''] before:absolute before:left-[5px] before:top-[6px] before:bottom-[6px] before:w-[2px] before:bg-outline-variant/40">
                <div className="relative">
                  <div className="absolute -left-[15px] top-1 w-2 h-2 rounded-full bg-primary" />
                  <p className="text-[10px] uppercase font-semibold text-on-surface-variant">Origin</p>
                  <p className="text-xs font-bold text-on-surface truncate">{trip.originName}</p>
                </div>
                <div className="relative">
                  <div className="absolute -left-[15px] top-1 w-2 h-2 rounded-full bg-secondary" />
                  <p className="text-[10px] uppercase font-semibold text-on-surface-variant">Destination</p>
                  <p className="text-xs font-bold text-on-surface truncate">{trip.destinationName}</p>
                </div>
              </div>

              <div className="flex gap-2 pt-1 border-t border-surface-container-high/60">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onScanPassClick?.(trip.id);
                  }}
                  className="flex-1 py-2 rounded-xl bg-surface-container-high text-on-surface text-xs font-semibold hover:bg-surface-container-highest transition-colors cursor-pointer text-center"
                >
                  Manage Riders
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onStartRideClick?.(trip.id);
                  }}
                  className="flex-1 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold hover:bg-primary-hover transition-colors cursor-pointer text-center"
                >
                  Start Ride
                </button>
              </div>
            </div>
          ))
        ) : (
          <div className="bg-surface-container-lowest p-5 rounded-2xl border border-outline-variant/30 flex flex-col items-center text-center gap-2">
            <span className="material-symbols-outlined text-[32px] text-outline">directions_bus</span>
            <p className="text-xs font-bold text-on-surface">No Assigned Shuttle Trips</p>
            <p className="text-[11px] text-on-surface-variant">
              Assigned corporate shuttle trips or published carpool offers will appear here.
            </p>
          </div>
        )}
      </div>

      {/* Vehicle Details & Turn Navigation */}
      {trips[0]?.vehicle && (
        <div className="bg-surface-container-low p-4 rounded-2xl flex items-center justify-between border border-outline-variant/30">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-white flex items-center justify-center text-primary border border-outline-variant/20">
              <span className="material-symbols-outlined text-[28px]">directions_bus</span>
            </div>
            <div>
              <h4 className="text-xs font-bold text-on-surface">{trips[0].vehicle.type}</h4>
              <p className="text-[11px] text-on-surface-variant">
                {trips[0].vehicle.plateNo} • {trips[0].vehicle.capacity} Seats
              </p>
            </div>
          </div>

          {onNavigationClick && (
            <button
              onClick={() => onNavigationClick(selectedTripId)}
              className="px-3 py-1.5 rounded-xl bg-primary/10 text-primary font-bold text-xs hover:bg-primary/20 transition-colors cursor-pointer flex items-center gap-1"
            >
              <span>HUD Nav</span>
              <span className="material-symbols-outlined text-[15px]">navigation</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
