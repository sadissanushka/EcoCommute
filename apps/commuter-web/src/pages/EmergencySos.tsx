import React, { useState, useRef, useEffect } from 'react';
import { safetyApi } from '../api/client';

interface EmergencySosProps {
  onBack: () => void;
}

export const EmergencySos: React.FC<EmergencySosProps> = ({ onBack }) => {
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0); // 0 to 100
  const [triggered, setTriggered] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [coords, setCoords] = useState<{ lat: number; lng: number; accuracy?: number } | null>(null);
  const [gpsUnavailable, setGpsUnavailable] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [alreadyOpen, setAlreadyOpen] = useState(false);

  const progressIntervalRef = useRef<any>(null);

  // Acquire real GPS position on mount
  useEffect(() => {
    if ('geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setCoords({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy),
          });
        },
        () => {
          // Never substitute a location: responders must not be sent to a made-up position.
          setGpsUnavailable(true);
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    } else {
      setGpsUnavailable(true);
    }
  }, []);

  const startHold = () => {
    if (triggered) return;
    setHolding(true);
    setProgress(0);

    const startTime = Date.now();
    const duration = 3000; // 3 seconds

    progressIntervalRef.current = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const pct = Math.min(100, Math.round((elapsed / duration) * 100));
      setProgress(pct);

      if (pct >= 100) {
        clearInterval(progressIntervalRef.current);
        activateSos();
      }
    }, 50);
  };

  const endHold = () => {
    if (triggered) return;
    setHolding(false);
    setProgress(0);
    if (progressIntervalRef.current) {
      clearInterval(progressIntervalRef.current);
    }
  };

  const activateSos = async () => {
    setTriggered(true);
    setSubmitting(true);
    setSendError(null);

    try {
      // Raised from the standalone SOS tab, so it is not tied to a trip; the live tracking
      // screen raises trip-bound SOS events. Location is sent only if the device provided one.
      const res = await safetyApi.triggerSos({
        ...(coords ? { lat: coords.lat, lng: coords.lng } : {}),
        note: 'SOS raised from the Emergency SOS screen',
      });
      setAlreadyOpen(res.status === 'already_open');
    } catch (err: any) {
      setTriggered(false);
      setProgress(0);
      setSendError(err?.message || 'SOS could not be sent');
    } finally {
      setSubmitting(false);
    }
  };

  // SVG ring circumference = 2 * PI * 44 = 276.46
  const strokeDashoffset = 276.46 - (276.46 * progress) / 100;

  return (
    <main className="relative w-full pt-4 bg-surface min-h-[calc(100vh-64px)] pb-24 max-w-md mx-auto font-sans">
      <div className="flex flex-col w-full px-4 space-y-4">
        {/* Top Safety Status */}
        <div className="flex items-center justify-end">
          <span className="text-xs font-bold text-on-surface-variant uppercase tracking-wider">
            Safety Shield Active
          </span>
        </div>

        {/* Live Location & Safety Assurance Banner */}
        <div className="w-full bg-surface-container-low rounded-2xl p-4 shadow-sm border border-outline-variant/30">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-full bg-primary/10">
                <span className="material-symbols-outlined text-primary text-[20px]">
                  fmd_good
                </span>
              </div>
              <div className="min-w-0">
                <span className="block text-[10px] uppercase font-bold text-outline">
                  Real GPS Position
                </span>
                <span className="block text-xs font-bold text-on-surface truncate">
                  {coords
                    ? `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}${coords.accuracy !== undefined ? ` (±${coords.accuracy}m)` : ''}`
                    : gpsUnavailable
                    ? 'Location unavailable: SOS will be sent without a position'
                    : 'Acquiring GPS location...'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-primary/10 text-primary text-[11px] font-bold">
              <span className="w-2 h-2 rounded-full bg-primary"></span>
              <span>Online</span>
            </div>
          </div>

          <div className="mt-2 pt-2 flex items-center gap-1.5 border-t border-surface-container-high/60">
            <span className="material-symbols-outlined text-primary text-[16px]">verified_user</span>
            <span className="text-[11px] text-on-surface-variant font-medium">
              Real-time PostGIS corridor buffer active for safety monitoring
            </span>
          </div>
        </div>

        {/* Primary SOS Trigger Card */}
        <div className="w-full bg-error-container text-on-error-container rounded-3xl p-6 shadow-md flex flex-col items-center text-center border border-error/20">
          <div className="flex flex-col items-center w-full">
            {/* Circular Progress Ring with SOS Button */}
            <div className="relative mb-4">
              <svg className="w-28 h-28 -rotate-90 transform" viewBox="0 0 100 100">
                <circle
                  className="text-error/20 fill-none"
                  cx="50"
                  cy="50"
                  r="44"
                  stroke="currentColor"
                  strokeWidth="5"
                />
                <circle
                  className="text-error fill-none transition-all duration-75"
                  cx="50"
                  cy="50"
                  r="44"
                  stroke="currentColor"
                  strokeWidth="5"
                  strokeDasharray="276.46"
                  strokeDashoffset={strokeDashoffset}
                  strokeLinecap="round"
                />
              </svg>

              <button
                onMouseDown={startHold}
                onMouseUp={endHold}
                onMouseLeave={endHold}
                onTouchStart={startHold}
                onTouchEnd={endHold}
                aria-label="Activate SOS"
                className={`absolute inset-0 m-auto w-20 h-20 rounded-full text-on-error shadow-xl flex flex-col items-center justify-center select-none cursor-pointer focus:outline-none transition-all active:scale-95 ${
                  triggered
                    ? 'bg-emerald-700'
                    : holding
                    ? 'bg-error scale-105'
                    : 'bg-error'
                }`}
              >
                <span className="material-symbols-outlined text-3xl">
                  {triggered ? 'done_all' : 'emergency'}
                </span>
                <span className="text-[11px] font-bold tracking-wider uppercase mt-0.5">
                  {triggered ? 'SENT' : 'SOS'}
                </span>
              </button>
            </div>

            <h2 className="text-lg font-bold text-on-error-container">
              {triggered
                ? submitting
                  ? 'Sending SOS…'
                  : alreadyOpen
                  ? 'SOS already active'
                  : 'SOS sent'
                : holding
                ? `Holding... ${progress}%`
                : 'Hold 3s for SOS'}
            </h2>

            <p className="text-xs text-on-error-container/85 mt-1 max-w-xs leading-relaxed">
              {triggered
                ? 'Your company safety coordinators have been alerted and your emergency contact (if set in Settings) has been emailed. For immediate danger call 119.'
                : 'Alerts your company safety coordinators and your emergency contact with your current position. This does not call the police; for immediate danger call 119.'}
            </p>

            {sendError && (
              <div role="alert" className="mt-3 w-full rounded-xl bg-red-600 text-white text-xs font-semibold px-3 py-2">
                SOS NOT SENT: {sendError}. Hold the button again to retry, or call 119.
              </div>
            )}

            <div className="mt-4 inline-flex items-center gap-1.5 bg-surface-container-lowest text-error px-3 py-1 rounded-full text-xs font-semibold shadow-sm">
              <span className="material-symbols-outlined text-[15px]">shield</span>
              <span>Auto-records incident telemetry in safety audit log</span>
            </div>
          </div>
        </div>

        {/* Priority Response Direct Call Contacts */}
        <div className="w-full flex flex-col space-y-2">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-bold text-on-surface uppercase tracking-wider">
              Emergency Contacts
            </span>
            <span className="text-[10px] text-outline">Sri Lanka (Direct)</span>
          </div>

          {/* Police & Ambulance Card */}
          <div className="w-full bg-surface-container-lowest rounded-2xl p-3.5 shadow-sm flex items-center justify-between border border-outline-variant/30">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-full bg-secondary-fixed text-on-secondary-fixed flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[22px]">local_police</span>
              </div>
              <div className="min-w-0">
                <h3 className="text-xs font-bold text-on-surface truncate">
                  Police & Suwa Seriya
                </h3>
                <p className="text-[11px] text-outline truncate">119 National • 1990 Medical</p>
              </div>
            </div>

            <a
              href="tel:119"
              aria-label="Call 119"
              className="w-10 h-10 rounded-full bg-secondary text-on-secondary flex items-center justify-center active:scale-95 shadow-md"
            >
              <span className="material-symbols-outlined text-[18px]">call</span>
            </a>
          </div>

          {/* Corporate Security Desk */}
          <div className="w-full bg-surface-container-lowest rounded-2xl p-3.5 shadow-sm flex items-center justify-between border border-outline-variant/30">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-full bg-primary-fixed text-on-primary-fixed flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[22px]">security</span>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-xs font-bold text-on-surface truncate">
                    Corporate Security HQ
                  </h3>
                  <span className="bg-primary-fixed text-on-primary-fixed text-[9px] font-bold px-1.5 py-0.2 rounded-full">
                    24/7
                  </span>
                </div>
                <p className="text-[11px] text-outline truncate">+94 11 710 0000</p>
              </div>
            </div>

            <a
              href="tel:+94117100000"
              aria-label="Call Corporate Security"
              className="w-10 h-10 rounded-full bg-primary text-on-primary flex items-center justify-center active:scale-95 shadow-md"
            >
              <span className="material-symbols-outlined text-[18px]">call</span>
            </a>
          </div>
        </div>
      </div>
    </main>
  );
};
