import React, { useEffect, useState } from 'react';
import { authApi, safetyApi } from '../api/client';
import { User } from '../types';

interface VerifyEmailProps {
  email: string;
  onVerified: (user: User) => void;
  onLogout: () => void;
}

const RESEND_COOLDOWN_SECONDS = 60;

function describeOtpError(err: any): string {
  switch (err?.code) {
    case 'INVALID_OTP': {
      const left = typeof err.attemptsRemaining === 'number' ? err.attemptsRemaining : null;
      if (left === 0) {
        return 'Incorrect code. No attempts left — please send a new code.';
      }
      return left !== null
        ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.`
        : 'Incorrect code. Please try again.';
    }
    case 'EXPIRED_OTP':
      return 'This code has expired. Please send a new code.';
    case 'MAX_ATTEMPTS_EXCEEDED':
      return 'Too many incorrect attempts. This code is no longer valid — please send a new code.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Please wait 60 seconds before requesting another code.';
    case 'INVALID_OR_EXPIRED_OTP':
      return 'No active code found for your email. Please send a new code.';
    case 'EMAIL_SEND_FAILED':
      return 'We could not send the email right now. Please try again in a moment.';
    case 'INVALID_DOMAIN':
      return 'Your email domain is not registered for the corporate commuter program.';
    default:
      return err?.message || 'Something went wrong. Please try again.';
  }
}

export const VerifyEmail: React.FC<VerifyEmailProps> = ({ email, onVerified, onLogout }) => {
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const handleSendCode = async () => {
    if (sending || cooldown > 0) return;
    setError(null);
    setNotice(null);
    setSending(true);
    try {
      const res: any = await safetyApi.requestOtp(email);
      if (res?.alreadyVerified) {
        // Verified elsewhere (e.g. another device): pick up the flag and continue.
        const refreshed = await authApi.refreshSession();
        if (refreshed?.verified) {
          onVerified(refreshed);
          return;
        }
        setError('This email is already verified. Please sign in again to continue.');
        return;
      }
      setCodeSent(true);
      setCode('');
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setNotice(`We sent a 6-digit code to ${email}. It expires in 10 minutes.`);
    } catch (err: any) {
      if (err?.code === 'RATE_LIMIT_EXCEEDED') {
        setCodeSent(true);
        setCooldown(RESEND_COOLDOWN_SECONDS);
      }
      setError(describeOtpError(err));
    } finally {
      setSending(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (verifying) return;
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code from your email.');
      return;
    }
    setError(null);
    setNotice(null);
    setVerifying(true);
    try {
      await safetyApi.confirmOtp(email, code);
      // The current access token still says unverified; rotate it so the new one carries the flag.
      const refreshed = await authApi.refreshSession();
      if (!refreshed || !refreshed.verified) {
        setError('Your email is verified, but we could not refresh your session. Please sign in again.');
        return;
      }
      onVerified(refreshed);
    } catch (err: any) {
      if (err?.code === 'MAX_ATTEMPTS_EXCEEDED' || err?.code === 'EXPIRED_OTP' || err?.code === 'INVALID_OR_EXPIRED_OTP') {
        setCode('');
      }
      setError(describeOtpError(err));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <main className="relative w-full bg-surface min-h-screen pb-safe flex flex-col justify-between items-center px-4 pt-safe font-sans">
      <div className="w-full max-w-md my-auto relative z-10 py-6">
        <div className="bg-surface-container-lowest rounded-2xl shadow-xl p-6 sm:p-8 w-full border border-outline-variant/30">
          {/* Card Header */}
          <div className="flex flex-col items-center text-center pb-6 border-b border-surface-container-high/60">
            <div className="w-16 h-16 mb-3 rounded-2xl bg-primary/10 flex items-center justify-center text-primary shadow-sm">
              <span className="material-symbols-outlined text-[36px]">mark_email_read</span>
            </div>
            <h1 className="text-2xl font-bold text-on-surface tracking-tight">Verify your email</h1>
            <p className="text-sm text-on-surface-variant mt-1">
              Confirm your corporate email to book shuttles, join carpools and use your wallet.
            </p>
            <p className="mt-3 px-3 py-1.5 rounded-full bg-surface text-xs font-semibold text-on-surface border border-outline-variant/40 break-all">
              {email}
            </p>
          </div>

          {notice && (
            <div className="mt-4 p-3.5 rounded-xl bg-emerald-50 text-emerald-800 text-xs flex items-center gap-2.5 border border-emerald-200">
              <span className="material-symbols-outlined text-[18px] text-emerald-600">check_circle</span>
              <span className="font-medium">{notice}</span>
            </div>
          )}

          {error && (
            <div className="mt-4 p-3 rounded-xl bg-error-container text-on-error-container text-xs flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px]">error</span>
              <span>{error}</span>
            </div>
          )}

          {!codeSent ? (
            <div className="pt-6">
              <button
                type="button"
                onClick={handleSendCode}
                disabled={sending}
                className="w-full py-3.5 bg-primary text-on-primary rounded-lg text-sm font-bold shadow-md active:scale-[0.98] hover:bg-primary-container transition-all flex items-center justify-center gap-2 disabled:opacity-75 cursor-pointer"
              >
                <span>{sending ? 'Sending code...' : 'Send code'}</span>
                <span className="material-symbols-outlined text-[20px]">send</span>
              </button>
            </div>
          ) : (
            <form className="space-y-4 pt-6" onSubmit={handleVerify}>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-on-surface block" htmlFor="otp-code">
                  6-digit code
                </label>
                <div className="relative group">
                  <span className="material-symbols-outlined absolute left-3.5 top-1/2 -translate-y-1/2 text-outline group-focus-within:text-primary transition-colors text-[20px]">
                    pin
                  </span>
                  <input
                    id="otp-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                      if (error) setError(null);
                    }}
                    placeholder="123456"
                    required
                    className="w-full pl-11 pr-4 py-3 bg-surface rounded-lg text-lg tracking-[0.5em] font-semibold text-on-surface outline-none border border-outline-variant/40 shadow-sm focus:border-primary focus:ring-2 focus:ring-primary/20 transition-all placeholder:text-outline placeholder:tracking-[0.5em]"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={verifying || code.length !== 6}
                className="w-full py-3.5 bg-primary text-on-primary rounded-lg text-sm font-bold shadow-md active:scale-[0.98] hover:bg-primary-container transition-all flex items-center justify-center gap-2 mt-2 disabled:opacity-75 cursor-pointer"
              >
                <span>{verifying ? 'Verifying...' : 'Verify'}</span>
                <span className="material-symbols-outlined text-[20px]">verified</span>
              </button>

              <div className="text-center text-xs text-on-surface-variant">
                Didn't get it?{' '}
                {cooldown > 0 ? (
                  <span className="font-semibold">Resend in {cooldown}s</span>
                ) : (
                  <button
                    type="button"
                    onClick={handleSendCode}
                    disabled={sending}
                    className="text-primary font-bold hover:underline cursor-pointer disabled:opacity-60"
                  >
                    {sending ? 'Sending...' : 'Resend code'}
                  </button>
                )}
              </div>
            </form>
          )}
        </div>
      </div>

      <div className="w-full text-center py-6 relative z-10">
        <p className="text-sm text-on-surface-variant">
          Wrong account?{' '}
          <button onClick={onLogout} className="text-primary font-bold ml-1 hover:underline cursor-pointer">
            Sign out
          </button>
        </p>
      </div>
    </main>
  );
};
