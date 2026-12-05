import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { v4 as uuidv4 } from 'uuid';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://localhost:3001';
const BOOKING_SERVICE_URL = process.env.BOOKING_SERVICE_URL || 'http://localhost:3002';
const ROUTING_SERVICE_URL = process.env.ROUTING_SERVICE_URL || 'http://localhost:3000';
const WALLET_SERVICE_URL = process.env.WALLET_SERVICE_URL || 'http://localhost:8083';
const SAFETY_SERVICE_URL = process.env.SAFETY_SERVICE_URL || 'http://localhost:4400';
const ANALYTICS_SERVICE_URL = process.env.ANALYTICS_SERVICE_URL || 'http://localhost:8085';

// Trust first proxy hop (Nginx) so rate limiting is per client IP, not Nginx IP
app.set('trust proxy', 1);

// 1. Security Headers & CORS
app.use(helmet());
const rawCorsOrigin = process.env.CORS_ORIGIN;
const corsOrigin =
  !rawCorsOrigin || rawCorsOrigin === '*'
    ? '*'
    : rawCorsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: corsOrigin }));

// 2. Request Correlation ID
app.use((req: Request, res: Response, next: NextFunction) => {
  const requestId = (req.headers['x-request-id'] as string) || uuidv4();
  req.headers['x-request-id'] = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});

// 3. Global Rate Limiter
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests from this IP, please try again after 15 minutes',
      details: {},
    },
  },
});
app.use(limiter);

// 4. Gateway Healthcheck
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'api-gateway',
    timestamp: new Date().toISOString(),
    ...(process.env.NODE_ENV !== 'production'
      ? {
          routes: {
            auth: AUTH_SERVICE_URL,
            booking: BOOKING_SERVICE_URL,
            routing: ROUTING_SERVICE_URL,
            wallet: WALLET_SERVICE_URL,
            safety: SAFETY_SERVICE_URL,
            analytics: ANALYTICS_SERVICE_URL,
          },
        }
      : {}),
  });
});

// 5. Proxy Helper
function buildProxy(target: string, pathFilter: string | string[], pathRewriteRule?: Record<string, string>) {
  return createProxyMiddleware({
    target,
    changeOrigin: true,
    pathFilter,
    pathRewrite: pathRewriteRule,
    on: {
      proxyRes: (proxyRes) => {
        delete proxyRes.headers['access-control-allow-origin'];
        delete proxyRes.headers['access-control-allow-credentials'];
        delete proxyRes.headers['access-control-allow-methods'];
        delete proxyRes.headers['access-control-allow-headers'];
      },
      error: (err, _req, res) => {
        console.error(`Proxy error targeting ${target}:`, err);
        const clientRes = res as Response;
        if (!clientRes.headersSent) {
          clientRes.status(502).json({
            error: {
              code: 'BAD_GATEWAY',
              message: 'Downstream microservice is unavailable',
              details: process.env.NODE_ENV !== 'production' ? { target, error: err.message } : {},
            },
          });
        }
      },
    },
  });
}

// 6. Microservice Routing Table

// Auth Service (/auth, /api/v1/auth)
app.use(buildProxy(AUTH_SERVICE_URL, ['/auth', '/api/v1/auth'], { '^/api/v1/auth': '/auth' }));

// Booking Service (/trips, /bookings, /vehicles, /waitlist, /admin)
app.use(buildProxy(BOOKING_SERVICE_URL, ['/trips', '/api/v1/trips'], { '^/api/v1/trips': '/trips' }));
app.use(buildProxy(BOOKING_SERVICE_URL, ['/bookings', '/api/v1/bookings'], { '^/api/v1/bookings': '/bookings' }));
app.use(buildProxy(BOOKING_SERVICE_URL, ['/vehicles', '/api/v1/vehicles'], { '^/api/v1/vehicles': '/vehicles' }));
app.use(buildProxy(BOOKING_SERVICE_URL, ['/waitlist', '/api/v1/waitlist'], { '^/api/v1/waitlist': '/waitlist' }));
app.use(buildProxy(BOOKING_SERVICE_URL, ['/admin', '/api/v1/admin'], { '^/api/v1/admin': '/admin' }));

// Routing Service (/route, /rides, /matches)
app.use(buildProxy(ROUTING_SERVICE_URL, ['/route', '/api/v1/route'], { '^/api/v1/route': '/route' }));
app.use(buildProxy(ROUTING_SERVICE_URL, ['/rides', '/api/v1/rides'], { '^/api/v1/rides': '/rides' }));
app.use(buildProxy(ROUTING_SERVICE_URL, ['/matches', '/api/v1/matches'], { '^/api/v1/matches': '/matches' }));

// Microservices proxy routing: Wallet & Carbon, Safety & Real-time, Analytics
app.use(buildProxy(WALLET_SERVICE_URL, ['/wallet', '/api/v1/wallet'], { '^/api/v1/wallet': '/wallet' }));
app.use(buildProxy(WALLET_SERVICE_URL, ['/carbon', '/api/v1/carbon'], { '^/api/v1/carbon': '/carbon' }));
app.use(buildProxy(WALLET_SERVICE_URL, ['/fair-split', '/api/v1/fair-split'], { '^/api/v1/fair-split': '/fair-split' }));
app.use(buildProxy(SAFETY_SERVICE_URL, ['/safety', '/api/v1/safety'], { '^/api/v1/safety': '/safety' }));
app.use(buildProxy(SAFETY_SERVICE_URL, ['/otp', '/api/v1/otp'], { '^/api/v1/otp': '/otp' }));
app.use(buildProxy(SAFETY_SERVICE_URL, ['/sos', '/api/v1/sos'], { '^/api/v1/sos': '/sos' }));
app.use(buildProxy(ANALYTICS_SERVICE_URL, ['/analytics', '/api/v1/analytics'], { '^/api/v1/analytics': '/analytics' }));
app.use(buildProxy(ANALYTICS_SERVICE_URL, ['/gov', '/api/v1/gov'], { '^/api/v1/gov': '/gov' }));

// 7. Global 404 Fallback
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: 'No endpoint mapped for requested path',
      details: {},
    },
  });
});

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`🌐 API Gateway listening on port ${PORT}`);
  });
}

export default app;
