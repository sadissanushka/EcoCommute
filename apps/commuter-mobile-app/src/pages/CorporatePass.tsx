import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { bookingApi } from '../api/client';
import { User, getAvatarInitials } from '../types';

interface CorporatePassProps {
  user?: User | null;
  onBack?: () => void;
}

interface PassData {
  bookingId: number;
  tripId: number;
  passCode: string;
  expiresInSeconds: number;
  qrPayload: string;
  seatLabels: string[];
  routeName: string;
  departAt: string;
  passengerName: string;
  status: string;
}

/**
 * Generates a deterministic 21x21 QR-style visual module grid directly from qrPayload bytes.
 */
function buildDeterministicMatrix(payload: string): boolean[][] {
  const size = 21;
  const grid: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const drawFinder = (r0: number, c0: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const inner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = border || inner;
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  let state = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    state ^= payload.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const inTopLeft = r < 8 && c < 8;
      const inTopRight = r < 8 && c >= size - 8;
      const inBottomLeft = r >= size - 8 && c < 8;
      const inCenter = r >= 8 && r <= 12 && c >= 8 && c <= 12;
      if (inTopLeft || inTopRight || inBottomLeft || inCenter) continue;

      state ^= (r * 31 + c * 17 + 7) >>> 0;
      state = Math.imul(state, 1664525) + 1013904223;
      state >>>= 0;
      grid[r][c] = (state & 1) === 1;
    }
  }

  return grid;
}

export const CorporatePass: React.FC<CorporatePassProps> = ({ user }) => {
  const [passData, setPassData] = useState<PassData | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState<number>(30);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);

  const loadPass = useCallback(async () => {
    try {
      setErrorMsg(null);
      const bookings = await bookingApi.getMyBookings();
      const activeBooking = bookings.find(
        (b) => b.status === 'confirmed' || b.status === 'boarded'
      );
      if (!activeBooking) {
        setPassData(null);
        setLoading(false);
        return;
      }

      const freshPass = await bookingApi.getBookingPass(activeBooking.id);
      setPassData(freshPass);
      setSecondsRemaining(freshPass.expiresInSeconds || 30);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load rotating boarding pass');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPass();
  }, [loadPass]);

  useEffect(() => {
    if (!passData) return;
    const timer = setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          loadPass();
          return 30;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [passData, loadPass]);

  const qrMatrix = useMemo(
    () => (passData?.qrPayload ? buildDeterministicMatrix(passData.qrPayload) : null),
    [passData?.qrPayload]
  );

  const companyName = user?.companyName || 'Verified Corporate Member';
  const employeeName = passData?.passengerName || user?.fullName || user?.email || 'Authenticated Commuter';
  const employeeId = user?.id ? `EMP-${user.id.toString().padStart(4, '0')}` : 'Unassigned';
  const corpId = user?.companyId ? `Corp ID #${user.companyId}` : 'Pending Org Link';

  return (
    <main className="flex flex-col relative w-full min-h-[calc(100vh-64px)] bg-slate-50 font-sans max-w-md mx-auto pb-24">
      {/* Top Status Strip */}
      <div className="flex items-center justify-between px-4 pt-3 pb-2 border-b border-slate-200 bg-white">
        <h1 className="text-base font-bold text-slate-900">Corporate Pass</h1>

        <div className="flex items-center gap-1.5 text-xs text-green-700 font-semibold">
          <span className="w-2 h-2 rounded-full bg-green-700" />
          <span>{passData ? 'Active Booking Pass' : 'No Active Booking'}</span>
        </div>
      </div>

      <div className="flex flex-col w-full px-4 pt-3 gap-3">
        {passData && (user?.preferences?.notifications?.passAlerts ?? true) && (
          <div className="px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 text-xs flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="material-symbols-outlined text-[18px] text-emerald-700 shrink-0">
                notifications_active
              </span>
              <span className="font-medium truncate">
                Pass Alert: Departure{' '}
                <strong>
                  {passData.departAt
                    ? new Date(passData.departAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : 'Scheduled'}
                </strong>{' '}
                · TOTP refreshes every 30s
              </span>
            </div>
          </div>
        )}

        {/* Micro Status / Notice */}
        <div className="flex items-center justify-between py-1">
          <div className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-green-700" />
            <span className="text-[11px] text-green-700 font-bold uppercase tracking-wider">
              {user?.verified ? 'Verified Transit Credential' : 'Verification Required'}
            </span>
          </div>
          <span className="text-[11px] text-slate-600 flex items-center gap-1 font-semibold">
            <span className="material-symbols-outlined text-[15px] text-green-700">verified_user</span>
            HMAC-TOTP Secured
          </span>
        </div>

        {/* Physical Digital Pass Card (Flat UI) */}
        <div className="w-full rounded-2xl bg-white border border-slate-200 p-5 flex flex-col gap-4">
          {/* Pass Header */}
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-green-50 flex items-center justify-center text-green-700">
                <span className="material-symbols-outlined text-[22px]">corporate_fare</span>
              </div>
              <div>
                <div className="flex items-center gap-1">
                  <h2 className="text-xs font-bold text-slate-900 tracking-tight">{companyName}</h2>
                  {user?.verified && (
                    <span className="material-symbols-outlined text-[14px] text-green-700">check_circle</span>
                  )}
                </div>
                <p className="text-[10px] text-slate-600 font-medium">
                  {passData ? passData.routeName : 'Corporate Shuttle Network'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 text-[11px] font-bold">
              <span className="material-symbols-outlined text-[15px] text-green-700">qr_code_2</span>
              <span>{passData ? `Booking #${passData.bookingId}` : 'Standby'}</span>
            </div>
          </div>

          {/* Commuter Identity Row */}
          <div className="flex items-center gap-3 py-1">
            <div className="w-12 h-12 rounded-full bg-green-50 text-green-800 border border-green-200 flex items-center justify-center font-bold text-lg select-none shrink-0">
              {getAvatarInitials(employeeName)}
            </div>
            <div className="flex flex-col min-w-0">
              <h3 className="text-base font-bold text-slate-900 truncate">{employeeName}</h3>
              <p className="text-xs text-slate-600 truncate">
                {user?.role === 'admin'
                  ? 'Fleet Administrator'
                  : user?.role === 'driver'
                    ? 'Shuttle Driver'
                    : 'Corporate Commuter'}
              </p>
              <div className="flex items-center gap-1 mt-0.5 text-[11px]">
                <span className="text-green-700 font-bold">{employeeId}</span>
                <span className="text-slate-300">•</span>
                <span className="text-slate-600">{corpId}</span>
              </div>
            </div>
          </div>

          {/* Pass Status / Seat Summary */}
          {passData && (
            <div className="px-3.5 py-2.5 rounded-xl bg-green-50 border border-green-100 flex items-center justify-between">
              <div className="flex flex-col">
                <span className="text-[10px] text-green-800 uppercase tracking-wider font-bold">
                  Assigned Seats
                </span>
                <span className="text-xs text-slate-900 font-semibold">
                  {passData.seatLabels.length > 0 ? passData.seatLabels.join(', ') : 'Assigned at check-in'}
                </span>
              </div>
              <span className="text-[11px] font-bold text-green-800 bg-green-100 px-2.5 py-1 rounded-lg uppercase">
                {passData.status}
              </span>
            </div>
          )}

          {/* Live TOTP QR Code or Authentic Empty / Error State */}
          {loading ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2 text-slate-600 text-xs">
              <span className="material-symbols-outlined text-[28px] text-green-700">sync</span>
              <span>Fetching cryptographic boarding pass...</span>
            </div>
          ) : errorMsg ? (
            <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex flex-col items-center gap-2 text-center">
              <span className="material-symbols-outlined text-[24px]">error_outline</span>
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={loadPass}
                className="mt-1 px-3 py-1.5 rounded-lg bg-red-600 text-white font-semibold text-xs cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : !passData || !qrMatrix ? (
            <div className="p-5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col items-center text-center gap-2">
              <span className="material-symbols-outlined text-[32px] text-slate-400">confirmation_number</span>
              <p className="text-xs font-bold text-slate-900">No Active Shuttle Booking</p>
              <p className="text-[11px] text-slate-600">
                Book a confirmed shuttle trip from Bookings to generate your rotating HMAC-TOTP boarding QR pass.
              </p>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-2">
              <div className="p-4 rounded-2xl bg-white border border-slate-200 flex flex-col items-center justify-center">
                <svg className="w-44 h-44" viewBox="0 0 21 21" shapeRendering="crispEdges" role="img" aria-label="Boarding QR code">
                  <rect width="21" height="21" fill="#ffffff" />
                  {qrMatrix.map((row, r) =>
                    row.map((filled, c) =>
                      filled ? <rect key={`${r}-${c}`} x={c} y={r} width="1" height="1" fill="#0f172a" /> : null
                    )
                  )}
                  {/* Center Identity Mark */}
                  <rect x="8" y="8" width="5" height="5" fill="#15803d" rx="0.6" />
                  <path d="M9.3 11.7 C 9.3 10.2, 11 9.7, 11.7 9.4 C 11.7 10.5, 11 11.7, 9.3 11.7 Z" fill="#ffffff" />
                </svg>
              </div>

              {/* Live Dynamic Token Refresher */}
              <div className="flex items-center gap-2 mt-3 text-xs text-slate-600 font-medium">
                <span className="material-symbols-outlined text-[15px] text-green-700">timer</span>
                <span>Rotates in {secondsRemaining}s</span>
                <span className="text-slate-300">•</span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(passData.passCode);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                  className="font-mono font-bold text-slate-900 px-2.5 py-1 rounded bg-slate-100 hover:bg-slate-200 cursor-pointer flex items-center gap-1"
                  title="Copy 6-digit pass code"
                >
                  <span>{passData.passCode}</span>
                  <span className="material-symbols-outlined text-[13px] text-green-700">
                    {copied ? 'check' : 'content_copy'}
                  </span>
                </button>
              </div>
              {copied && (
                <span className="text-[11px] text-green-700 font-semibold mt-1">
                  Passcode copied to clipboard
                </span>
              )}
            </div>
          )}

          {/* Contactless Validation Note */}
          <div className="w-full py-2.5 px-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-center gap-2 text-xs font-semibold text-slate-700">
            <span className="material-symbols-outlined text-[18px] text-green-700">sensors</span>
            <span>Present QR code or 6-digit token to driver on boarding</span>
          </div>
        </div>
      </div>
    </main>
  );
};
