import dotenv from 'dotenv';
dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';

function resolveSecret(envKey: string, devFallback: string): string {
  const value = process.env[envKey];
  if (value && value.trim().length > 0) {
    return value;
  }
  if (nodeEnv === 'production') {
    throw new Error(`FATAL: ${envKey} environment variable must be configured in production`);
  }
  return devFallback;
}

export const config = {
  port: parseInt(process.env.PORT || '4400', 10),
  nodeEnv,
  jwtSecret: resolveSecret('JWT_SECRET', 'dev-only-jwt-secret-not-for-production'),
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/corporate_shuttle',
  dbHost: process.env.DB_HOST || 'localhost',
  dbPort: parseInt(process.env.DB_PORT || '5432', 10),
  dbUser: process.env.DB_USER || 'postgres',
  dbPassword: process.env.DB_PASSWORD || 'postgres',
  dbName: process.env.DB_NAME || 'corporate_shuttle',
  wsTicketTtlSec: parseInt(process.env.WS_TICKET_TTL_SEC || '30', 10),
  heartbeatIntervalMs: 30000,
  maxMissedPongs: 2,
  rateLimitPerSec: 2,
  maxPayloadBytes: 2048,
  otpSecret: resolveSecret('OTP_SECRET', 'dev-only-otp-secret-not-for-production'),
  otpTtlMinutes: 10,
  maxOtpAttempts: 5,

  // Outgoing email (OTP delivery). Leave SMTP_HOST empty in development to log mails to the console.
  smtpHost: (process.env.SMTP_HOST || '').trim(),
  smtpPort: parseInt(process.env.SMTP_PORT || '587', 10),
  smtpSecure: (process.env.SMTP_SECURE || 'false').trim().toLowerCase() === 'true',
  smtpUser: (process.env.SMTP_USER || '').trim(),
  smtpPass: process.env.SMTP_PASS || '',
  mailFrom: (process.env.MAIL_FROM || '').trim() || 'EcoCommute <no-reply@ecocommute.local>',
};
