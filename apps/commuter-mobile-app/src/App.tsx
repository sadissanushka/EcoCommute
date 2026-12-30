import React, { useState, useEffect, useCallback } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { StatusBar, Style } from '@capacitor/status-bar';

import { Home } from './pages/Home';
import { SeatSelection } from './pages/SeatSelection';
import { LiveTracking } from './pages/LiveTracking';
import { EmergencySos } from './pages/EmergencySos';
import { Wallet } from './pages/Wallet';
import { Login } from './pages/Login';
import { Register } from './pages/Register';
import { VerifyEmail } from './pages/VerifyEmail';
import { BookRide } from './pages/BookRide';
import { RidesHub, RidesHubMode, PassengerRideType } from './pages/RidesHub';
import { MyBookings } from './pages/MyBookings';
import { StartRide } from './pages/StartRide';
import { CorporatePass } from './pages/CorporatePass';
import { CommutePreferences } from './pages/CommutePreferences';
import { ScanPassengerPass } from './pages/ScanPassengerPass';
import { ActiveDriverNavigation } from './pages/ActiveDriverNavigation';
import { PublishRideModal } from './pages/PublishRideModal';
import { Settings } from './pages/Settings';

import { User, getAvatarInitials } from './types';
import {
  getCachedUser,
  clearSession,
  authApi,
  getAccessToken,
} from './api/client';

type ViewMode =
  | 'home'
  | 'rides'
  | 'booking'
  | 'seats'
  | 'tracking'
  | 'wallet'
  | 'sos'
  | 'bookings'
  | 'driver'
  | 'start-ride'
  | 'scan-pass'
  | 'driver-nav'
  | 'pass'
  | 'preferences'
  | 'settings'
  | 'login'
  | 'register'
  | 'verify-email';

const VALID_VIEWS = new Set<ViewMode>([
  'home',
  'rides',
  'booking',
  'seats',
  'tracking',
  'wallet',
  'sos',
  'bookings',
  'driver',
  'start-ride',
  'scan-pass',
  'driver-nav',
  'pass',
  'preferences',
  'settings',
  'login',
  'register',
  'verify-email',
]);

function parseHashRoute(hasUser: boolean): { view: ViewMode; tripId: number | null; tripKind?: 'shuttle' | 'carpool' } {
  const raw = (typeof window !== 'undefined' ? window.location.hash : '').replace(/^#\/?/, '').trim();
  if (!raw) {
    return { view: hasUser ? 'home' : 'login', tripId: null };
  }
  const [segment, idSegment, kindSegment] = raw.split('/');
  const parsedId = idSegment ? parseInt(idSegment, 10) : NaN;
  const tripId = !isNaN(parsedId) && parsedId > 0 ? parsedId : null;
  if (VALID_VIEWS.has(segment as ViewMode)) {
    const view = segment as ViewMode;
    if (!hasUser && view !== 'login' && view !== 'register') {
      return { view: 'login', tripId: null };
    }
    return { view, tripId, tripKind: kindSegment === 'shuttle' || kindSegment === 'carpool' ? kindSegment : undefined };
  }
  return { view: hasUser ? 'home' : 'login', tripId: null };
}

export const App: React.FC = () => {
  const [currentUser, setCurrentUser] = useState<User | null>(() => getCachedUser());
  const isDriverOrAdmin = currentUser?.role === 'driver' || currentUser?.role === 'admin';

  // Navigation View State synchronized with URL hash
  const initialRoute = parseHashRoute(Boolean(getCachedUser()));
  const [viewMode, setViewMode] = useState<ViewMode>(initialRoute.view);
  const [selectedTripId, setSelectedTripId] = useState<number | null>(initialRoute.tripId);
  const [selectedTripKind, setSelectedTripKind] = useState<'shuttle' | 'carpool' | undefined>(initialRoute.tripKind);
  const [sosTripId, setSosTripId] = useState<number>();
  const [selectedPartySize, setSelectedPartySize] = useState<number>(1);
  const [showPublishModal, setShowPublishModal] = useState<boolean>(false);
  const [settingsSubView, setSettingsSubView] = useState<'main' | 'personal-info'>('main');
  const [ridesHubMode, setRidesHubMode] = useState<RidesHubMode | undefined>(undefined);
  const [ridesPassengerType, setRidesPassengerType] = useState<PassengerRideType | undefined>(
    undefined
  );

  const openRidesHub = (mode?: RidesHubMode, passengerType?: PassengerRideType) => {
    setRidesHubMode(mode);
    setRidesPassengerType(passengerType);
    setViewMode('rides');
  };

  const handleHeaderBack = () => {
    if (viewMode === 'settings' && settingsSubView === 'personal-info') {
      setSettingsSubView('main');
      return;
    }
    if (viewMode === 'preferences') {
      setViewMode('settings');
      return;
    }
    if (viewMode === 'start-ride' || viewMode === 'scan-pass' || viewMode === 'driver-nav') {
      openRidesHub('drive');
      return;
    }
    if (viewMode === 'seats') {
      openRidesHub('ride', 'shuttle');
      return;
    }
    setViewMode('home');
  };

  const [registrationNotice, setRegistrationNotice] = useState<{
    email: string;
    message: string;
  } | null>(null);

  const handleLogout = useCallback(() => {
    clearSession();
    setCurrentUser(null);
    setSelectedTripId(null);
    setViewMode('login');
  }, []);

  // Verify and sync authenticated employee session on tab mount & listen for expired tokens
  useEffect(() => {
    const token = getAccessToken();

    if (token) {
      authApi
        .getMe()
        .then((verifiedUser) => {
          if (verifiedUser) {
            setCurrentUser(verifiedUser);
          } else {
            handleLogout();
          }
        })
        .catch(() => {
          handleLogout();
        });
    }

    const onAuthExpired = () => handleLogout();
    window.addEventListener('ecocommute:auth-expired', onAuthExpired);
    return () => window.removeEventListener('ecocommute:auth-expired', onAuthExpired);
  }, [handleLogout]);

  // Keep viewMode synced with URL hash for deep links & browser back/forward
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {});
    StatusBar.setStyle({ style: Style.Light }).catch(() => {});

    let listenerHandle: { remove: () => Promise<void> } | null = null;
    let cancelled = false;

    CapacitorApp.addListener('backButton', ({ canGoBack }) => {
      const hash = window.location.hash;
      if (hash === '#/home' || hash === '#/login' || hash === '#/verify-email') {
        CapacitorApp.exitApp();
        return;
      }
      if (canGoBack) {
        window.history.back();
      } else {
        setViewMode('home');
      }
    }).then((handle) => {
      if (cancelled) {
        handle.remove().catch(() => {});
      } else {
        listenerHandle = handle;
      }
    });

    return () => {
      cancelled = true;
      listenerHandle?.remove().catch(() => {});
    };
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHashRoute(Boolean(getCachedUser()));
      if (parsed.tripId !== null) {
        setSelectedTripId(parsed.tripId);
        setSelectedTripKind(parsed.tripKind);
      }
      setViewMode(parsed.view);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    // 'driver' and 'scan-pass' are shuttle-driver/admin tools;
    // 'driver-nav' and 'start-ride' are also accessible to employees hosting their own carpool ride!
    const strictDriverOnlyViews: ViewMode[] = ['driver', 'scan-pass'];
    if (currentUser && !isDriverOrAdmin && strictDriverOnlyViews.includes(viewMode)) {
      setViewMode('home');
      return;
    }
    const tripSuffixViews: ViewMode[] = ['seats', 'tracking', 'start-ride', 'scan-pass', 'driver-nav'];
    const nextHash =
      selectedTripId && tripSuffixViews.includes(viewMode)
        ? `#/${viewMode}/${selectedTripId}${selectedTripKind ? '/' + selectedTripKind : ''}`
        : `#/${viewMode}`;
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }, [viewMode, selectedTripId, selectedTripKind, currentUser, isDriverOrAdmin]);

  const handleLoginSuccess = (user: User) => {
    setCurrentUser(user);
    // Unverified employees must finish corporate email OTP before using the app.
    setViewMode(user.verified ? 'home' : 'verify-email');
  };

  // If on Login view or unauthenticated
  if (viewMode === 'login' || (!currentUser && viewMode !== 'register')) {
    return (
      <div className="relative w-full min-h-screen bg-surface">
        <Login
          initialEmail={registrationNotice?.email}
          registrationNotice={registrationNotice?.message}
          onSuccess={(user) => {
            setRegistrationNotice(null);
            handleLoginSuccess(user);
          }}
          onGoToRegister={() => {
            setRegistrationNotice(null);
            setViewMode('register');
          }}
        />
      </div>
    );
  }

  // If on Register view
  if (viewMode === 'register') {
    return (
      <div className="relative w-full min-h-screen bg-surface">
        <Register
          onSuccess={(user) => {
            // Registration keeps the new session; continue straight to email verification.
            setRegistrationNotice(null);
            setCurrentUser(user);
            setViewMode(user.verified ? 'home' : 'verify-email');
          }}
          onGoToLogin={() => setViewMode('login')}
        />
      </div>
    );
  }

  // Signed in but corporate email not yet verified: this is the only screen available.
  if (currentUser && !currentUser.verified) {
    return (
      <div className="relative w-full min-h-screen bg-surface">
        <VerifyEmail
          email={currentUser.email}
          onVerified={(verifiedUser) => {
            setCurrentUser(verifiedUser);
            setViewMode('home');
          }}
          onLogout={() => {
            void authApi.logout();
            handleLogout();
          }}
        />
      </div>
    );
  }

  // Commuter Hub and Auxiliary Flows
  return (
    <div className="min-h-screen bg-surface flex flex-col font-sans">
      {/* Header with Screen Title and User Profile / Settings */}
      <header className="fixed top-0 w-full z-40 bg-surface/85 backdrop-blur-xl pt-safe shadow-[0_1px_8px_rgba(0,0,0,0.04)] border-b border-surface-container-high/50">
        <div className="h-16 px-4 flex items-center justify-between max-w-lg mx-auto">
          <div className="flex items-center gap-2">
            {viewMode !== 'home' ? (
              <button
                onClick={handleHeaderBack}
                className="w-9 h-9 -ml-1 flex items-center justify-center rounded-full text-on-surface hover:bg-surface-container-high active:bg-surface-container-highest transition-colors cursor-pointer"
                title="Go back"
                aria-label="Go back"
              >
                <span className="material-symbols-outlined text-[22px]">arrow_back</span>
              </button>
            ) : (
              <div className="w-8 h-8 rounded-xl bg-primary/10 flex items-center justify-center text-primary">
                <span className="material-symbols-outlined text-[20px]">directions_bus</span>
              </div>
            )}

            <span className="font-bold text-base text-on-surface">
              {viewMode === 'booking'
                ? 'Find Your Shuttle'
                : viewMode === 'rides' || viewMode === 'driver'
                  ? 'Rides'
                  : viewMode === 'seats'
                    ? 'Seat Selection'
                    : viewMode === 'start-ride'
                      ? 'Start Active Ride'
                      : viewMode === 'scan-pass'
                        ? 'Scan Passenger Pass'
                        : viewMode === 'driver-nav'
                          ? 'Live Ride Navigation'
                          : viewMode === 'tracking'
                            ? 'Live Telematics'
                            : viewMode === 'sos'
                              ? 'Emergency SOS'
                              : viewMode === 'wallet'
                                ? 'Wallet & ESG'
                                : viewMode === 'bookings'
                                  ? 'My Rides & Bookings'
                                  : viewMode === 'pass'
                                    ? 'Corporate Pass'
                                    : viewMode === 'settings'
                                      ? settingsSubView === 'personal-info'
                                        ? 'Personal Info'
                                        : 'Settings'
                                      : viewMode === 'preferences'
                                        ? 'Commute Preferences'
                                        : 'Home'}
            </span>
          </div>

          {/* Right Header: Profile Avatar and Settings Gear Button */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setViewMode('settings')}
              className="w-8 h-8 rounded-full bg-primary/10 text-primary border border-primary/20 flex items-center justify-center font-bold text-xs uppercase select-none cursor-pointer hover:bg-primary/20 transition-colors"
              title={currentUser?.fullName || 'User Profile'}
            >
              {getAvatarInitials(currentUser?.fullName)}
            </button>

            <button
              type="button"
              onClick={() => setViewMode('settings')}
              title="Settings"
              aria-label="Open Settings"
              className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                viewMode === 'settings' || viewMode === 'preferences'
                  ? 'bg-primary/10 text-primary'
                  : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
              }`}
            >
              <span className="material-symbols-outlined text-[22px]">settings</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Page Body */}
      <div
        className={`pt-16 ${
          viewMode === 'tracking' || viewMode === 'driver-nav' ? 'pb-16' : 'pb-20'
        } flex-1 flex flex-col`}
      >
        {viewMode === 'home' && (
          <Home
            user={currentUser}
            onNavigateToBook={() => openRidesHub('ride', 'shuttle')}
            onNavigateToCarpool={() => openRidesHub('ride', 'carpool')}
            onOpenPublishModal={() => setShowPublishModal(true)}
            onNavigateToTracking={(tripId, kind) => {
              setSelectedTripKind(kind);
              if (tripId) setSelectedTripId(tripId);
              setViewMode('tracking');
            }}
            onNavigateToDriverNav={(tripId) => {
              setSelectedTripKind('carpool');
              setSelectedTripId(tripId);
              setViewMode('driver-nav');
            }}
            onNavigateToWallet={() => setViewMode('wallet')}
            onNavigateToSos={() => { setSosTripId(undefined); setViewMode('sos'); }}
            onNavigateToPass={() => setViewMode('pass')}
            onNavigateToPreferences={() => setViewMode('preferences')}
            onNavigateToDriver={() => openRidesHub('drive')}
          />
        )}

        {viewMode === 'booking' && (
          <RidesHub
            user={currentUser}
            initialMode="ride"
            initialPassengerType="shuttle"
            onSelectShuttleTrip={(tripId, partySize) => {
              setSelectedTripKind('shuttle');
              setSelectedTripId(tripId);
              setSelectedPartySize(partySize || 1);
              setViewMode('seats');
            }}
            onNavigateHome={() => setViewMode('home')}
            onNavigateToBookings={() => setViewMode('bookings')}
            onNavigateToPreferences={() => setViewMode('preferences')}
            onOpenPublishModal={() => setShowPublishModal(true)}
            onStartRideClick={(tripId) => {
              setSelectedTripKind('shuttle');
              if (tripId) setSelectedTripId(tripId);
              setViewMode('start-ride');
            }}
            onScanPassClick={(tripId) => {
              setSelectedTripKind('shuttle');
              if (tripId) setSelectedTripId(tripId);
              setViewMode('scan-pass');
            }}
            onNavigationClick={(tripId) => {
              setSelectedTripKind('shuttle');
              if (tripId) setSelectedTripId(tripId);
              setViewMode('driver-nav');
            }}
            onTrackCarpoolRide={(tripId) => {
              setSelectedTripKind('carpool');
              setSelectedTripId(tripId);
              setViewMode('tracking');
            }}
          />
        )}

        {viewMode === 'seats' && selectedTripId !== null && (
          <SeatSelection
            tripId={selectedTripId}
            partySize={selectedPartySize}
            onBookingSuccess={() => setViewMode('bookings')}
            onBack={() => openRidesHub('ride', 'shuttle')}
            onNavigateToBookings={() => setViewMode('bookings')}
          />
        )}

        {viewMode === 'seats' && selectedTripId === null && (
          <BookRide
            user={currentUser}
            onSelectTrip={(tripId, partySize) => {
              setSelectedTripKind('shuttle');
              setSelectedTripId(tripId);
              setSelectedPartySize(partySize || 1);
              setViewMode('seats');
            }}
            onNavigateHome={() => setViewMode('home')}
            onNavigateToBookings={() => setViewMode('bookings')}
            onNavigateToCarpool={() => openRidesHub('ride', 'carpool')}
            onNavigateToPreferences={() => setViewMode('preferences')}
          />
        )}

        {viewMode === 'tracking' && (
          <LiveTracking
            user={currentUser}
            tripId={selectedTripId ?? undefined}
            tripKind={selectedTripKind}
            onOpenSos={(id) => { setSosTripId(id); setViewMode('sos'); }}
            onBack={() => setViewMode('home')}
            onNavigateToBooking={() => openRidesHub('ride', 'shuttle')}
            onNavigateToPreferences={() => setViewMode('preferences')}
          />
        )}

        {viewMode === 'sos' && <EmergencySos safetyTripId={sosTripId} user={currentUser} onBack={() => setViewMode('home')} />}

        {(viewMode === 'rides' || (viewMode === 'driver' && isDriverOrAdmin)) && (
          <RidesHub
            user={currentUser}
            initialMode={viewMode === 'driver' ? 'drive' : ridesHubMode}
            initialPassengerType={ridesPassengerType}
            onSelectShuttleTrip={(tripId, partySize) => {
              setSelectedTripKind('shuttle');
              setSelectedTripId(tripId);
              setSelectedPartySize(partySize || 1);
              setViewMode('seats');
            }}
            onNavigateHome={() => setViewMode('home')}
            onNavigateToBookings={() => setViewMode('bookings')}
            onNavigateToPreferences={() => setViewMode('preferences')}
            onOpenPublishModal={() => setShowPublishModal(true)}
            onStartRideClick={(tripId) => {
              setSelectedTripKind('shuttle');
              if (tripId) setSelectedTripId(tripId);
              setViewMode('start-ride');
            }}
            onScanPassClick={(tripId) => {
              setSelectedTripKind('shuttle');
              if (tripId) setSelectedTripId(tripId);
              setViewMode('scan-pass');
            }}
            onNavigationClick={(tripId) => {
              setSelectedTripKind('shuttle');
              if (tripId) setSelectedTripId(tripId);
              setViewMode('driver-nav');
            }}
            onTrackCarpoolRide={(tripId) => {
              setSelectedTripKind('carpool');
              setSelectedTripId(tripId);
              setViewMode('tracking');
            }}
          />
        )}

        {viewMode === 'wallet' && <Wallet />}

        {viewMode === 'bookings' && (
          <MyBookings
            user={currentUser}
            onBack={() => setViewMode('home')}
            onNavigateToFindShuttle={() => openRidesHub('ride', 'shuttle')}
            onNavigateToCarpool={() => openRidesHub('ride', 'carpool')}
            onTrackTrip={(tripId, kind) => {
              setSelectedTripKind(kind);
              setSelectedTripId(tripId);
              setViewMode('tracking');
            }}
            onStartCarpoolNav={(tripId) => {
              setSelectedTripKind('carpool');
              setSelectedTripId(tripId);
              setViewMode('driver-nav');
            }}
          />
        )}

        {viewMode === 'start-ride' && (
          <StartRide
            tripId={selectedTripId ?? undefined}
            tripKind={selectedTripKind}
            onBack={() => openRidesHub('drive')}
            onScanPassClick={isDriverOrAdmin ? () => setViewMode('scan-pass') : undefined}
            onNavigationClick={() => setViewMode('driver-nav')}
          />
        )}

        {viewMode === 'scan-pass' && isDriverOrAdmin && (
          <ScanPassengerPass
            tripId={selectedTripId ?? undefined}
            onBack={() => openRidesHub('drive')}
            onNavigateToNavigation={() => setViewMode('driver-nav')}
          />
        )}

        {viewMode === 'driver-nav' && (
          <ActiveDriverNavigation
            onBack={() => openRidesHub('drive')}
            onScanPassClick={isDriverOrAdmin ? () => setViewMode('scan-pass') : undefined}
            tripId={selectedTripId ?? undefined}
            tripKind={selectedTripKind}
          />
        )}

        {viewMode === 'pass' && (
          <CorporatePass user={currentUser} onBack={() => setViewMode('home')} />
        )}

        {viewMode === 'preferences' && (
          <CommutePreferences
            user={currentUser}
            onUserUpdated={(updated) => setCurrentUser(updated)}
            onBack={() => setViewMode('settings')}
          />
        )}

        {viewMode === 'settings' && (
          <Settings
            user={currentUser}
            subView={settingsSubView}
            onChangeSubView={setSettingsSubView}
            onUserUpdated={(updated) => setCurrentUser(updated)}
            onLogout={handleLogout}
            onNavigateToPreferences={() => setViewMode('preferences')}
            onNavigateToPass={() => setViewMode('pass')}
            onNavigateToWallet={() => setViewMode('wallet')}
            onNavigateToSos={() => { setSosTripId(undefined); setViewMode('sos'); }}
          />
        )}
      </div>

      {/* Publish Carpool Ride Modal */}
      <PublishRideModal
        isOpen={showPublishModal}
        user={currentUser}
        onClose={() => setShowPublishModal(false)}
        onPublished={(data) => {
          if (data?.tripId) {
            setSelectedTripId(Number(data.tripId));
          }
          openRidesHub('drive');
        }}
      />

      {/* Floating Bottom Navigation (Clean 5 Tabs + SOS) */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 bg-surface/90 backdrop-blur-xl border-t border-outline-variant/30 pb-safe shadow-[0_-2px_12px_rgba(0,0,0,0.05)]">
        <div className="flex items-center justify-around h-16 max-w-lg mx-auto px-1">
          <button
            onClick={() => setViewMode('home')}
            className={`flex-1 flex flex-col items-center justify-center py-1 transition-all cursor-pointer ${
              viewMode === 'home' ? 'text-primary font-bold' : 'text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[21px]">home</span>
            <span className="text-[10px] mt-0.5">Home</span>
          </button>

          <button
            onClick={() => openRidesHub(undefined, undefined)}
            className={`flex-1 flex flex-col items-center justify-center py-1 transition-all cursor-pointer ${
              viewMode === 'rides' ||
              viewMode === 'booking' ||
              viewMode === 'seats' ||
              viewMode === 'driver' ||
              viewMode === 'start-ride' ||
              viewMode === 'scan-pass' ||
              viewMode === 'driver-nav'
                ? 'text-primary font-bold'
                : 'text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[21px]">commute</span>
            <span className="text-[10px] mt-0.5">Rides</span>
          </button>

          <button
            onClick={() => setViewMode('bookings')}
            className={`flex-1 flex flex-col items-center justify-center py-1 transition-all cursor-pointer ${
              viewMode === 'bookings' ? 'text-primary font-bold' : 'text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[21px]">confirmation_number</span>
            <span className="text-[10px] mt-0.5">Bookings</span>
          </button>

          <button
            onClick={() => setViewMode('tracking')}
            className={`flex-1 flex flex-col items-center justify-center py-1 transition-all cursor-pointer ${
              viewMode === 'tracking' ? 'text-primary font-bold' : 'text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[21px]">radar</span>
            <span className="text-[10px] mt-0.5">Tracking</span>
          </button>

          <button
            onClick={() => setViewMode('wallet')}
            className={`flex-1 flex flex-col items-center justify-center py-1 transition-all cursor-pointer ${
              viewMode === 'wallet' ? 'text-primary font-bold' : 'text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[21px]">account_balance_wallet</span>
            <span className="text-[10px] mt-0.5">Wallet</span>
          </button>

          <button
            onClick={() => setViewMode('sos')}
            className="flex flex-col items-center justify-center -mt-4 p-1.5 rounded-full active:scale-95 transition-transform cursor-pointer"
          >
            <div className="w-11 h-11 rounded-full bg-error text-on-error flex items-center justify-center shadow-lg shadow-error/30">
              <span className="material-symbols-outlined text-[22px]">emergency</span>
            </div>
            <span className="text-[9px] font-bold text-error mt-0.5 uppercase">SOS</span>
          </button>
        </div>
      </nav>
    </div>
  );
};

export default App;
