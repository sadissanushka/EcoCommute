/**
 * Corporate email verification (Module 4) helpers shared by the VerifyEmail screen and the
 * booking flow. Codes are issued and checked by safety-service (POST /otp/request, /otp/confirm);
 * a confirmed code sets core.users.corporate_verified, which booking-service enforces.
 */

/** Error code booking-service returns when the caller has not verified their corporate email. */
export const UNVERIFIED_CODE = 'UNVERIFIED_CORPORATE_EMAIL';

export function isUnverifiedError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === UNVERIFIED_CODE);
}

/** Keeps only digits and caps at 6, so pasted text like "123 456" becomes "123456". */
export function normaliseOtpInput(text: string): string {
  return text.replace(/\D/g, '').slice(0, 6);
}

export function isCompleteOtp(code: string): boolean {
  return /^\d{6}$/.test(code);
}

const COOLDOWN_CODES = new Set(['RATE_LIMIT_EXCEEDED', 'OTP_GUESS_BUDGET_EXHAUSTED']);

/**
 * Seconds until another code may be requested, from a parsed API error of the OTP endpoints
 * (429 RATE_LIMIT_EXCEEDED / OTP_GUESS_BUDGET_EXHAUSTED carry retryAfterSec). Returns 0 when the
 * error is not a cooldown.
 */
export function cooldownFromError(err: { code?: string; details?: Record<string, any> } | null | undefined): number {
  if (!err || !err.code || !COOLDOWN_CODES.has(err.code)) return 0;
  const sec = Number(err.details?.retryAfterSec);
  return Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : 0;
}

/** User-facing text for safety-service OTP error codes. */
export function otpErrorMessage(err: { code?: string; message?: string; details?: Record<string, any> }): string {
  switch (err.code) {
    case 'INVALID_OTP': {
      const left = Number(err.details?.attemptsRemaining);
      return Number.isFinite(left) ? `That code is incorrect. ${left} attempt${left === 1 ? '' : 's'} left.` : 'That code is incorrect.';
    }
    case 'EXPIRED_OTP':
      return 'That code has expired. Request a new one.';
    case 'MAX_ATTEMPTS_EXCEEDED':
      return 'Too many wrong attempts. Request a new code.';
    case 'INVALID_OR_EXPIRED_OTP':
      return 'No active code for this email. Request a new one.';
    case 'INVALID_DOMAIN':
      return 'Your email domain is not registered with a corporate commuter programme. Contact your company admin.';
    case 'RATE_LIMIT_EXCEEDED':
      return err.message || 'Please wait before requesting another code.';
    case 'OTP_GUESS_BUDGET_EXHAUSTED':
      return err.message || 'Too many incorrect codes for this email. Please try again later.';
    default:
      return err.message || 'Something went wrong. Please try again.';
  }
}

/** Intro line of the verification screen for why the user landed there. */
export function verificationIntro(reason: 'booking' | 'signup' | undefined): string {
  if (reason === 'signup') return 'Your account is ready. Verify your corporate email to book shuttles and rides.';
  if (reason === 'booking') return 'Booking is available to verified employees only.';
  return 'Verify your corporate email to book shuttles and rides.';
}

/** After sign-up the code is requested automatically, as on the web; elsewhere the user asks for it. */
export function shouldAutoRequestCode(reason: 'booking' | 'signup' | undefined): boolean {
  return reason === 'signup';
}
