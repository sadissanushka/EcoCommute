import {
  shouldAutoRequestCode,
  verificationIntro,
  UNVERIFIED_CODE,
  cooldownFromError,
  isCompleteOtp,
  isUnverifiedError,
  normaliseOtpInput,
  otpErrorMessage,
} from '../lib/verification';

describe('Module 4: corporate email verification helpers', () => {
  test('recognises the booking-service 403 for unverified users', () => {
    expect(isUnverifiedError({ code: UNVERIFIED_CODE, message: 'x', details: {}, status: 403 })).toBe(true);
    expect(isUnverifiedError({ code: 'FORBIDDEN', status: 403 })).toBe(false);
    expect(isUnverifiedError(null)).toBe(false);
    expect(isUnverifiedError('UNVERIFIED_CORPORATE_EMAIL')).toBe(false);
  });

  test('normalises pasted or spaced codes to six digits', () => {
    expect(normaliseOtpInput('123 456')).toBe('123456');
    expect(normaliseOtpInput('12-34-56-78')).toBe('123456');
    expect(normaliseOtpInput('abc')).toBe('');
  });

  test('only a full 6-digit code is complete', () => {
    expect(isCompleteOtp('123456')).toBe(true);
    expect(isCompleteOtp('12345')).toBe(false);
    expect(isCompleteOtp('12345a')).toBe(false);
  });

  test('reads the resend cooldown from a 429 RATE_LIMIT_EXCEEDED error', () => {
    expect(cooldownFromError({ code: 'RATE_LIMIT_EXCEEDED', details: { retryAfterSec: 42 } })).toBe(42);
    expect(cooldownFromError({ code: 'RATE_LIMIT_EXCEEDED', details: {} })).toBe(0);
    expect(cooldownFromError({ code: 'INVALID_OTP', details: { retryAfterSec: 42 } })).toBe(0);
    expect(cooldownFromError(null)).toBe(0);
  });

  test('a spent per-email guess budget also locks the resend button', () => {
    expect(cooldownFromError({ code: 'OTP_GUESS_BUDGET_EXHAUSTED', details: { retryAfterSec: 1800 } })).toBe(1800);
    expect(otpErrorMessage({ code: 'OTP_GUESS_BUDGET_EXHAUSTED' })).toMatch(/Too many incorrect codes/);
    expect(otpErrorMessage({ code: 'OTP_GUESS_BUDGET_EXHAUSTED', message: 'Try again in 30 min.' })).toBe('Try again in 30 min.');
  });

  test('maps safety-service OTP errors to user-facing messages', () => {
    expect(otpErrorMessage({ code: 'INVALID_OTP', details: { attemptsRemaining: 2 } })).toBe(
      'That code is incorrect. 2 attempts left.'
    );
    expect(otpErrorMessage({ code: 'INVALID_OTP', details: { attemptsRemaining: 1 } })).toBe(
      'That code is incorrect. 1 attempt left.'
    );
    expect(otpErrorMessage({ code: 'EXPIRED_OTP' })).toMatch(/expired/);
    expect(otpErrorMessage({ code: 'MAX_ATTEMPTS_EXCEEDED' })).toMatch(/Too many/);
    expect(otpErrorMessage({ code: 'INVALID_DOMAIN' })).toMatch(/domain/);
    expect(otpErrorMessage({ code: 'SOMETHING_ELSE', message: 'Server said no' })).toBe('Server said no');
  });
});

describe('verification screen entry points', () => {
  test('only a fresh sign-up sends the code without a tap', () => {
    expect(shouldAutoRequestCode('signup')).toBe(true);
    expect(shouldAutoRequestCode('booking')).toBe(false);
    expect(shouldAutoRequestCode(undefined)).toBe(false);
  });

  test('explains why the user is asked to verify', () => {
    expect(verificationIntro('signup')).toMatch(/account is ready/);
    expect(verificationIntro('booking')).toMatch(/verified employees only/);
    expect(verificationIntro(undefined)).toMatch(/Verify your corporate email/);
  });
});
