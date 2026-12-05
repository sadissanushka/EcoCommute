import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { bookingRouter } from './routes/booking.routes';
import { adminRouter } from './routes/admin.routes';
import { pool } from './db/pool';
import { expireStaleHolds } from './services/seatAllocation';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3002;

app.use(helmet());
const rawCorsOrigin = process.env.CORS_ORIGIN;
const corsOrigin =
  !rawCorsOrigin || rawCorsOrigin === '*'
    ? '*'
    : rawCorsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: corsOrigin }));
app.use(express.json());

// Health check
app.get('/health', async (_req: Request, res: Response) => {
  try {
    const dbRes = await pool.query('SELECT 1 as alive');
    res.status(200).json({
      status: 'ok',
      service: 'booking-service',
      timestamp: new Date().toISOString(),
      database: dbRes.rows.length > 0 ? 'connected' : 'disconnected',
    });
  } catch (err: any) {
    res.status(503).json({
      status: 'error',
      service: 'booking-service',
      timestamp: new Date().toISOString(),
      database: 'unreachable',
      error: process.env.NODE_ENV === 'production' ? 'Database health check failed' : err.message,
    });
  }
});

// Mount booking and admin endpoints
app.use('/', bookingRouter);
app.use('/admin', adminRouter);

// Global 404 handler
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'The requested booking resource was not found',
      details: {},
    },
  });
});

// Global error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Unhandled booking error:', err);
  res.status(err.status || 500).json({
    error: {
      code: err.code || 'INTERNAL_SERVER_ERROR',
      message:
        process.env.NODE_ENV === 'production'
          ? 'An unexpected error occurred'
          : err.message || 'An unexpected error occurred',
      details: process.env.NODE_ENV === 'development' ? err.stack : {},
    },
  });
});

if (process.env.NODE_ENV !== 'test') {
  // Safe periodic cleanup of stale holds (cleanup layer)
  setInterval(async () => {
    try {
      await expireStaleHolds(pool as any);
    } catch {
      // quiet error suppression for background sweep
    }
  }, 60000);

  app.listen(PORT, () => {
    console.log(`🚌 Booking Service listening on port ${PORT}`);
  });
}

export default app;
