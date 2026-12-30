import React, { useState, useEffect, useCallback } from 'react';
import { bookingApi, routingApi } from '../api/client';
import { ManifestPassenger, ShuttleTrip } from '../types';

interface StartRideProps {
  onBack?: () => void;
  onScanPassClick?: () => void;
  onNavigationClick?: () => void;
  tripId?: number;
  tripKind?: 'shuttle' | 'carpool';
}

export const StartRide: React.FC<StartRideProps> = ({
  onBack,
  onScanPassClick,
  onNavigationClick,
  tripId,
  tripKind,
}) => {
  const [trip, setTrip] = useState<ShuttleTrip | null>(null);
  const [isCarpool, setIsCarpool] = useState<boolean>(false);
  const [otpInput, setOtpInput] = useState('');
  const [passengers, setPassengers] = useState<ManifestPassenger[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [statusUpdating, setStatusUpdating] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ text: string; success: boolean } | null>(null);

  const loadTripAndManifest = useCallback(async () => {
    if (!tripId) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const carpoolDetails = tripKind === 'shuttle' ? null : await routingApi.getCarpoolTrip(tripId);
      if (carpoolDetails) {
        setIsCarpool(true);
        setTrip({
          id: carpoolDetails.id,
          routeId: carpoolDetails.id,
          routeName: carpoolDetails.routeName,
          originName: carpoolDetails.originName,
          destinationName: carpoolDetails.destinationName,
          departAt: carpoolDetails.departAt || new Date().toISOString(),
          arriveAt: carpoolDetails.departAt || new Date().toISOString(),
          status: carpoolDetails.status,
          driverName: carpoolDetails.driverName,
          availableSeats: carpoolDetails.availableSeats,
          vehicle: carpoolDetails.vehicle,
        });
        setPassengers(
          carpoolDetails.passengers.map((p, idx) => ({
            id: `#CP-${idx + 1}`,
            bookingId: idx + 1,
            userId: Number(p.userId) || idx + 1,
            name: p.name,
            email: '',
            org: `${p.originName} → ${p.destinationName}`,
            partySize: p.seats,
            status: carpoolDetails.status === 'in_progress' || carpoolDetails.status === 'completed' ? 'Boarded' : 'Waiting',
            seat: `${p.seats} Seat(s)`,
            otp: '',
            passCode: '',
          }))
        );
        return;
      }

      setIsCarpool(false);
      const [tripDetails, list] = await Promise.all([
        bookingApi.getTripDetails(tripId).catch(() => null),
        bookingApi.getTripManifest(tripId).catch(() => [] as ManifestPassenger[]),
      ]);
      setTrip(tripDetails);
      setPassengers(list);
    } catch (err: any) {
      setFeedback({ text: err?.message || 'Failed to load trip manifest.', success: false });
    } finally {
      setLoading(false);
    }
  }, [tripId, tripKind]);

  useEffect(() => {
    loadTripAndManifest();
  }, [loadTripAndManifest]);

  const boardedCount = passengers.filter((p) => p.status === 'Boarded').length;

  const handleVerifyOtp = async () => {
    if (!tripId || !otpInput.trim() || isCarpool) return;
    try {
      setFeedback(null);
      const res = await bookingApi.boardPassenger(tripId, { passCode: otpInput.trim() });
      if (res.success) {
        setPassengers((prev) =>
          prev.map((p) => (p.bookingId === res.bookingId ? { ...p, status: 'Boarded' as const } : p))
        );
        setOtpInput('');
        setFeedback({
          text: `Passenger ${res.passengerName} verified and boarded.`,
          success: true,
        });
      }
    } catch (err: any) {
      setFeedback({
        text: err.message || 'Invalid or expired pass code.',
        success: false,
      });
    }
  };

  const currentStatus = trip?.status || 'scheduled';
  const nextStatusMap: Record<
    string,
    { target: 'boarding' | 'in_progress' | 'completed'; label: string; icon: string }
  > = isCarpool
    ? {
        scheduled: { target: 'in_progress', label: 'Start Ride & Share GPS', icon: 'play_arrow' },
        boarding: { target: 'in_progress', label: 'Start Ride & Share GPS', icon: 'play_arrow' },
        in_progress: { target: 'completed', label: 'Complete Trip', icon: 'flag' },
      }
    : {
        scheduled: { target: 'boarding', label: 'Open Boarding', icon: 'door_open' },
        boarding: { target: 'in_progress', label: 'Start Transit & GPS', icon: 'play_arrow' },
        in_progress: { target: 'completed', label: 'Complete Trip', icon: 'flag' },
      };
  const nextTransition = nextStatusMap[currentStatus];

  const handleTransitionStatus = async () => {
    if (!tripId || !nextTransition || statusUpdating) return;
    try {
      setStatusUpdating(true);
      setFeedback(null);
      if (isCarpool) {
        const res = await routingApi.updateCarpoolTripStatus(tripId, nextTransition.target);
        setTrip((prev) => (prev ? { ...prev, status: res.trip.status } : prev));
        setFeedback({ text: `Carpool ride is now ${res.trip.status.replace('_', ' ')}.`, success: true });
        if (res.trip.status === 'in_progress' && onNavigationClick) {
          onNavigationClick();
          return;
        }
      } else {
        const res = await bookingApi.updateTripStatus(tripId, nextTransition.target);
        setTrip((prev) => (prev ? { ...prev, status: res.trip.status } : prev));
        setFeedback({ text: `Trip status updated to ${res.trip.status.replace('_', ' ')}.`, success: true });
        if (res.trip.status === 'in_progress' && onNavigationClick) {
          onNavigationClick();
          return;
        }
        if (res.trip.status === 'completed') {
          await loadTripAndManifest();
        }
      }
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to update trip status.', success: false });
    } finally {
      setStatusUpdating(false);
    }
  };

  if (!tripId) {
    return (
      <div className="max-w-md mx-auto px-4 pb-24 pt-6 font-sans text-slate-900">
        <div className="bg-white border border-slate-200 rounded-2xl p-6 text-center space-y-3">
          <span className="material-symbols-outlined text-[32px] text-slate-400">directions_bus</span>
          <h2 className="text-sm font-bold">No Active Trip Selected</h2>
          <p className="text-xs text-slate-600">
            Select an assigned shuttle or published carpool ride to manage boarding and live GPS navigation.
          </p>
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="px-4 py-2 rounded-xl bg-green-700 text-white text-xs font-bold cursor-pointer"
            >
              Back to Dashboard
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto px-4 pb-24 font-sans text-slate-900">
      {/* Status Strip */}
      <div className="flex items-center justify-between py-2.5 border-b border-slate-200">
        <span className="text-xs font-semibold text-slate-600">
          {isCarpool ? `Carpool #${tripId}` : `Trip #${tripId} Check-In`}
        </span>
        <span className="text-[11px] bg-green-50 text-green-800 border border-green-200 px-2.5 py-1 rounded-full font-bold uppercase">
          {currentStatus.replace('_', ' ')}
        </span>
      </div>

      {feedback && (
        <div
          className={`mt-3 p-3 rounded-xl text-xs font-medium border flex items-center gap-2 ${
            feedback.success
              ? 'bg-green-50 text-green-800 border-green-200'
              : 'bg-red-50 text-red-700 border-red-200'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]">
            {feedback.success ? 'check_circle' : 'error'}
          </span>
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Ride Overview Card */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3 mt-3">
        <div className="flex items-start justify-between">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-green-700">
              {trip?.routeName || `Trip #${tripId}`}
            </div>
            <h1 className="text-base font-bold text-slate-900 mt-0.5">
              {trip ? `${trip.originName} → ${trip.destinationName}` : 'Loading route details...'}
            </h1>
            {trip?.vehicle && (
              <p className="text-[11px] text-slate-600">
                {trip.vehicle.type} ({trip.vehicle.plateNo})
              </p>
            )}
          </div>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 uppercase">
            {trip?.departAt
              ? new Date(trip.departAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              : '--:--'}
          </span>
        </div>

        {/* Capacity & Manifest Strip */}
        <div className="grid grid-cols-3 gap-2 p-3 bg-slate-50 rounded-xl text-center border border-slate-200">
          <div>
            <div className="text-[10px] uppercase font-semibold text-slate-600">Matched/Booked</div>
            <div className="text-xs font-bold text-slate-900">{passengers.length}</div>
          </div>
          <div>
            <div className="text-[10px] uppercase font-semibold text-slate-600">Boarded</div>
            <div className="text-xs font-bold text-green-700">{boardedCount}</div>
          </div>
          <div>
            <div className="text-[10px] uppercase font-semibold text-slate-600">Capacity</div>
            <div className="text-xs font-bold text-slate-900">{trip?.vehicle?.capacity ?? '--'}</div>
          </div>
        </div>

        {/* Action Buttons: Nav & Lifecycle Transition */}
        <div className="flex gap-2">
          {onNavigationClick && (
            <button
              type="button"
              onClick={onNavigationClick}
              className="flex-1 py-2.5 rounded-xl bg-slate-800 text-white font-bold text-xs flex items-center justify-center gap-1 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">navigation</span>
              <span>Launch Live GPS Nav</span>
            </button>
          )}

          {nextTransition && (
            <button
              type="button"
              disabled={statusUpdating}
              onClick={handleTransitionStatus}
              className="flex-1 py-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-1 cursor-pointer bg-green-700 hover:bg-green-800 text-white disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[16px]">{nextTransition.icon}</span>
              <span>{statusUpdating ? 'Updating...' : nextTransition.label}</span>
            </button>
          )}
        </div>
      </div>

      {/* Boarding Manifest & Rotating Pass Gate */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3 mt-3">
        <div className="flex items-center justify-between pb-2 border-b border-slate-100">
          <div>
            <h2 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
              {isCarpool ? 'Matched Carpool Riders' : 'Boarding Verification Gate'}
            </h2>
            <p className="text-[10px] text-slate-600">
              {isCarpool
                ? 'Matched colleagues who can see your live location once transit starts.'
                : 'Scan commuter QR pass or verify their 6-digit rotating pass code.'}
            </p>
          </div>
          <span className="text-xs font-bold text-green-700">
            {boardedCount} / {passengers.length}
          </span>
        </div>

        {!isCarpool && onScanPassClick && (
          <button
            type="button"
            onClick={onScanPassClick}
            className="w-full py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 font-bold text-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px] text-green-700">qr_code_scanner</span>
            <span>Open Camera Scanner Viewfinder</span>
          </button>
        )}

        {!isCarpool && (
          <div className="flex items-center gap-2">
            <input
              type="text"
              maxLength={6}
              placeholder="Enter passenger 6-digit pass code..."
              value={otpInput}
              onChange={(e) => setOtpInput(e.target.value)}
              className="flex-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs outline-none text-slate-900 font-mono"
            />
            <button
              type="button"
              onClick={handleVerifyOtp}
              className="px-4 py-2 bg-green-700 hover:bg-green-800 text-white text-xs font-bold rounded-xl cursor-pointer"
            >
              Verify
            </button>
          </div>
        )}

        {/* Passenger List */}
        <div className="space-y-2 pt-1">
          {loading ? (
            <p className="text-xs text-slate-500 text-center py-2">Loading passenger manifest...</p>
          ) : passengers.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-2">No riders booked or matched yet.</p>
          ) : (
            passengers.map((p) => {
              const isBoarded = p.status === 'Boarded';
              return (
                <div
                  key={p.bookingId}
                  className="flex items-center justify-between p-2.5 bg-slate-50 rounded-xl border border-slate-200"
                >
                  <div>
                    <div className="font-bold text-xs text-slate-900">{p.name}</div>
                    <div className="text-[10px] text-slate-600">
                      {p.org ? `${p.org} • ` : ''}
                      {p.seat}
                    </div>
                  </div>

                  <span
                    className={`text-[10px] px-2.5 py-0.5 rounded-full font-bold ${
                      isBoarded ? 'bg-green-100 text-green-800' : 'bg-slate-200 text-slate-700'
                    }`}
                  >
                    {isBoarded ? (isCarpool ? 'Active' : 'Boarded') : 'Confirmed'}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
