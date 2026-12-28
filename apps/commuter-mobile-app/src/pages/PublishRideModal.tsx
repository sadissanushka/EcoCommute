import React, { useState, useEffect } from 'react';
import { getCachedUser, routingApi } from '../api/client';

interface PublishRideModalProps {
  isOpen: boolean;
  onClose: () => void;
  onPublished?: (data: any) => void;
}

export const CORRIDOR_HUB_COORDS: Record<string, { lat: number; lng: number }> = {
  'Kaduwela Interchange': { lat: 6.9315, lng: 79.9822 },
  'Malabe Tech Horizon': { lat: 6.904, lng: 79.954 },
  'Battaramulla Junction': { lat: 6.898, lng: 79.921 },
  'Rajagiriya': { lat: 6.9094, lng: 79.8961 },
  'Borella Junction': { lat: 6.915, lng: 79.878 },
  'Barnes Place Hub': { lat: 6.9125, lng: 79.8655 },
  'Colombo Fort CBD': { lat: 6.9344, lng: 79.8428 },
  'Kollupitiya': { lat: 6.9065, lng: 79.851 },
  'Bambalapitiya': { lat: 6.8914, lng: 79.8557 },
  'Mount Lavinia': { lat: 6.8378, lng: 79.8656 },
  'Moratuwa UoM': { lat: 6.7969, lng: 79.9018 },
  'Kottawa Interchange': { lat: 6.841, lng: 79.965 },
};

export const CORRIDOR_HUB_NAMES = Object.keys(CORRIDOR_HUB_COORDS);

export const PublishRideModal: React.FC<PublishRideModalProps> = ({
  isOpen,
  onClose,
  onPublished,
}) => {
  const [origin, setOrigin] = useState('Battaramulla Junction');
  const [destination, setDestination] = useState('Colombo Fort CBD');
  const [departureDate, setDepartureDate] = useState(() => {
    return new Date().toISOString().split('T')[0];
  });
  const [departureTime, setDepartureTime] = useState('08:15');
  const [availableSeats, setAvailableSeats] = useState(3);
  const [vehicle, setVehicle] = useState('');
  const [womenOnly, setWomenOnly] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSwap = () => {
    const temp = origin;
    setOrigin(destination);
    setDestination(temp);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!origin.trim() || !destination.trim()) {
      setErrorMsg('Origin and destination are required.');
      return;
    }
    if (origin.trim().toLowerCase() === destination.trim().toLowerCase()) {
      setErrorMsg('Origin and destination cannot be the same location.');
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(departureTime.trim())) {
      setErrorMsg('Please select a valid departure time.');
      return;
    }

    const originCoord = CORRIDOR_HUB_COORDS[origin] || CORRIDOR_HUB_COORDS['Battaramulla Junction'];
    const destCoord = CORRIDOR_HUB_COORDS[destination] || CORRIDOR_HUB_COORDS['Colombo Fort CBD'];
    const cachedUser = getCachedUser();

    try {
      setSubmitting(true);
      const res = await routingApi.publishRide({
        type: 'offer',
        userId: String(cachedUser?.id || 1),
        userName: cachedUser?.fullName || undefined,
        originName: origin,
        destinationName: destination,
        origin: originCoord,
        destination: destCoord,
        timeWindowStart: `${departureDate} ${departureTime}`,
        womenOnly,
        seats: availableSeats,
        vehicle: vehicle.trim() || 'Corporate Carpool Sedan',
      });

      window.dispatchEvent(new CustomEvent('ecocommute:rides-updated', { detail: res?.data }));
      setSuccessMsg('Ride offer published! Passengers along your corridor can now match & join.');
      if (onPublished) {
        onPublished({
          id: res?.data?.id,
          tripId: res?.data?.tripId,
          origin,
          destination,
          departureDate,
          departureTime,
          availableSeats,
          womenOnly,
        });
      }
      setTimeout(() => {
        setSuccessMsg(null);
        onClose();
      }, 700);
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to publish ride offer. Please check your session.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="publish-ride-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-surface-container-lowest border border-outline-variant/40 rounded-2xl shadow-xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-outline-variant/20">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-primary text-[22px]">directions_car</span>
            <h2 id="publish-ride-title" className="text-lg font-bold text-on-surface">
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

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-4">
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

          {/* Origin & Destination with Swap */}
          <div className="space-y-3 p-4 bg-surface-container-low rounded-xl">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-primary">Corridor Route</span>
              <button
                type="button"
                onClick={handleSwap}
                className="text-xs text-secondary font-semibold hover:underline cursor-pointer"
              >
                Swap Endpoints
              </button>
            </div>

            <div className="space-y-2.5">
              <div className="flex flex-col gap-1">
                <label htmlFor="pub-origin" className="text-[11px] font-semibold text-on-surface-variant">
                  Pickup Origin
                </label>
                <select
                  id="pub-origin"
                  required
                  value={origin}
                  onChange={(e) => setOrigin(e.target.value)}
                  className="px-3 py-2 bg-surface-container-lowest border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-medium"
                >
                  {CORRIDOR_HUB_NAMES.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="pub-dest" className="text-[11px] font-semibold text-on-surface-variant">
                  Workplace Destination
                </label>
                <select
                  id="pub-dest"
                  required
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                  className="px-3 py-2 bg-surface-container-lowest border border-outline-variant/30 rounded-lg text-xs outline-none text-on-surface font-medium"
                >
                  {CORRIDOR_HUB_NAMES.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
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

          {/* Vehicle & Women-Only Filter (Contract C3) */}
          <div className="p-4 bg-surface-container-low rounded-xl space-y-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="pub-vehicle" className="text-xs font-semibold text-on-surface">
                Vehicle Plate / Model
              </label>
              <input
                id="pub-vehicle"
                type="text"
                value={vehicle}
                onChange={(e) => setVehicle(e.target.value)}
                placeholder="e.g. Hybrid Sedan • WP-CAB-1234"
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
                Women-Only Commute Match (Contract C3 verified)
              </span>
            </label>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-3 pt-2">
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
