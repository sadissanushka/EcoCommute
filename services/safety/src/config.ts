import dotenv from 'dotenv';
dotenv.config();

const int = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : parseInt(v, 10));

export const config = {
  port: int(process.env.PORT, 4400),
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret: process.env.JWT_SECRET || 'super-secret-jwt-key-for-dev-change-in-prod-2026!',
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/corporate_shuttle',
  wsTicketTtlSec: int(process.env.WS_TICKET_TTL_SEC, 30),
  heartbeatIntervalMs: 30000,
  rateLimitPerSec: 2,
  maxPayloadBytes: 2048,

  // Corporate email OTP
  otpSecret: process.env.OTP_SECRET || 'corporate-otp-secret-hmac-key-2026',
  otpTtlMinutes: 10,
  maxOtpAttempts: 5,
  otpResendCooldownSec: 60,
  // Per-client-IP limits on the unauthenticated OTP endpoints (0 disables). The per-email
  // cooldown above does not stop one client from spraying many addresses or codes.
  otpIpWindowMs: int(process.env.OTP_IP_WINDOW_MS, 15 * 60 * 1000),
  otpIpRequestMax: int(process.env.OTP_IP_REQUEST_MAX, 10),
  otpIpConfirmMax: int(process.env.OTP_IP_CONFIRM_MAX, 30),
  // Wrong guesses allowed per email across all of its codes in a rolling window. Without it a new
  // code every cooldown period gives 5 fresh guesses each time (~300/hour).
  otpEmailGuessBudget: int(process.env.OTP_EMAIL_GUESS_BUDGET, 15),
  otpEmailGuessWindowMin: int(process.env.OTP_EMAIL_GUESS_WINDOW_MIN, 60),
  // Which proxy hops may set X-Forwarded-For (Express 'trust proxy'). The default trusts the
  // gateway on the Docker network and loopback, never public addresses.
  trustProxy: process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal',

  // Outbound mail (Nodemailer). When SMTP_HOST is unset the mailer writes messages to the
  // service log instead of sending them, and says so loudly at startup.
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: int(process.env.SMTP_PORT, 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'EcoCommute Safety <no-reply@ecocommute.local>',
  },

  // Movement detectors (stall + trip end), evaluated on GPS timestamps, not wall-clock timers
  stallSpeedMps: 1.0,              // below this the vehicle is treated as stationary
  stallRadiusM: 40,                // max drift while still "stationary"
  stallMinDurationSec: int(process.env.STALL_MIN_DURATION_SEC, 300),
  tripEndRadiusM: 150,             // distance from corridor terminus that counts as "arrived"
  tripEndDwellSec: 60,             // stationary time at the terminus before closing the trip

  // Trip watchdog (signal lost / overdue), evaluated on a periodic sweep over real tracking rows
  signalLostSec: int(process.env.SIGNAL_LOST_SEC, 120),      // tracked stream silent this long -> signal_lost
  overdueGraceMin: int(process.env.OVERDUE_GRACE_MIN, 15),    // minutes past planned arrival -> overdue
  watchdogLookbackMin: int(process.env.WATCHDOG_LOOKBACK_MIN, 360), // only trips tracked this recently
  watchdogIntervalMs: int(process.env.WATCHDOG_INTERVAL_MS, 30000),

  // Location data retention (proposal: "defined retention")
  trackingRetentionDays: int(process.env.TRACKING_RETENTION_DAYS, 30),
  retentionSweepIntervalMs: 60 * 60 * 1000,
};
