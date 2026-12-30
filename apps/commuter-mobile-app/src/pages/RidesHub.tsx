import React, { useState, useEffect } from 'react';
import { User } from '../types';
import { BookRide } from './BookRide';
import { RideMatching } from './RideMatching';
import { DriverDashboard } from './DriverDashboard';

export type RidesHubMode = 'ride' | 'drive';
export type PassengerRideType = 'shuttle' | 'carpool';

interface RidesHubProps {
  user: User | null;
  initialMode?: RidesHubMode;
  initialPassengerType?: PassengerRideType;
  onSelectShuttleTrip: (tripId: number, partySize: number) => void;
  onNavigateHome: () => void;
  onNavigateToBookings: () => void;
  onNavigateToPreferences: () => void;
  onOpenPublishModal: () => void;
  onStartRideClick: (tripId?: number) => void;
  onScanPassClick: (tripId?: number) => void;
  onNavigationClick: (tripId?: number) => void;
  onTrackCarpoolRide: (tripId: number) => void;
}

export const RidesHub: React.FC<RidesHubProps> = ({
  user,
  initialMode,
  initialPassengerType,
  onSelectShuttleTrip,
  onNavigateHome,
  onNavigateToBookings,
  onNavigateToPreferences,
  onOpenPublishModal,
  onStartRideClick,
  onScanPassClick,
  onNavigationClick,
  onTrackCarpoolRide,
}) => {
  const isDriverOrAdmin = user?.role === 'driver' || user?.role === 'admin';
  const defaultMode: RidesHubMode = initialMode ?? (isDriverOrAdmin ? 'drive' : 'ride');
  const defaultPassengerType: PassengerRideType =
    initialPassengerType ?? (user?.preferences?.transitMode === 'carpool' ? 'carpool' : 'shuttle');

  const [mode, setMode] = useState<RidesHubMode>(defaultMode);
  const [passengerType, setPassengerType] = useState<PassengerRideType>(defaultPassengerType);

  useEffect(() => {
    if (initialMode) setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (initialPassengerType) setPassengerType(initialPassengerType);
  }, [initialPassengerType]);

  return (
    <div className="w-full max-w-lg mx-auto flex flex-col font-sans">
      {/* Unified Ride / Drive Top Switcher (Proper Ride-App Mode Bar) */}
      <div className="px-4 pt-2.5 pb-1.5 bg-surface">
        <div className="grid grid-cols-2 p-1 rounded-2xl bg-surface-container-high border border-outline-variant/25 gap-1">
          <button
            type="button"
            onClick={() => setMode('ride')}
            className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              mode === 'ride'
                ? 'bg-primary text-on-primary shadow-sm'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[17px]">hail</span>
            <span>Ride (Passenger)</span>
          </button>

          <button
            type="button"
            onClick={() => setMode('drive')}
            className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              mode === 'drive'
                ? 'bg-primary text-on-primary shadow-sm'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[17px]">directions_car</span>
            <span>{isDriverOrAdmin ? 'Drive (Driver Hub)' : 'Drive (Offer Ride)'}</span>
          </button>
        </div>

        {/* Sub-mode Pill strictly for Passenger mode: Shuttle vs Carpool */}
        {mode === 'ride' && (
          <div className="flex items-center gap-2 mt-2">
            <button
              type="button"
              onClick={() => setPassengerType('shuttle')}
              className={`flex-1 py-1.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-colors cursor-pointer ${
                passengerType === 'shuttle'
                  ? 'bg-primary/10 text-primary border-primary/35'
                  : 'bg-surface-container-lowest text-on-surface-variant border-outline-variant/25 hover:bg-surface-container-low'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">directions_bus</span>
              <span>Corporate Shuttle</span>
            </button>

            <button
              type="button"
              onClick={() => setPassengerType('carpool')}
              className={`flex-1 py-1.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-colors cursor-pointer ${
                passengerType === 'carpool'
                  ? 'bg-secondary/10 text-secondary border-secondary/35'
                  : 'bg-surface-container-lowest text-on-surface-variant border-outline-variant/25 hover:bg-surface-container-low'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">diversity_3</span>
              <span>Colleague Carpool</span>
            </button>
          </div>
        )}
      </div>

      {/* Mode Body */}
      {mode === 'ride' ? (
        passengerType === 'shuttle' ? (
          <BookRide
            user={user}
            onSelectTrip={onSelectShuttleTrip}
            onNavigateHome={onNavigateHome}
            onNavigateToBookings={onNavigateToBookings}
            onNavigateToCarpool={() => setPassengerType('carpool')}
            onNavigateToPreferences={onNavigateToPreferences}
          />
        ) : (
          <RideMatching
            user={user}
            roleMode="passenger"
            onStartCarpoolRide={(tripId) => onNavigationClick(tripId)}
            onTrackCarpoolRide={onTrackCarpoolRide}
            onNavigateToPreferences={onNavigateToPreferences}
          />
        )
      ) : isDriverOrAdmin ? (
        <DriverDashboard
          embedded
          onPublishClick={onOpenPublishModal}
          onStartRideClick={onStartRideClick}
          onScanPassClick={onScanPassClick}
          onNavigationClick={onNavigationClick}
        />
      ) : (
        <RideMatching
          user={user}
          roleMode="driver"
          onStartCarpoolRide={(tripId) => onNavigationClick(tripId)}
          onTrackCarpoolRide={onTrackCarpoolRide}
          onNavigateToPreferences={onNavigateToPreferences}
        />
      )}
    </div>
  );
};
