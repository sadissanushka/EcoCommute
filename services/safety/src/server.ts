import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import http from 'http';
import { WebSocketServer } from 'ws';
import { config } from './config';
import { healthRouter } from './routes/health';
import { ticketRouter, redeemTicket } from './routes/ticket';
import { otpRouter } from './routes/otp';
import { sosRouter } from './routes/sos';
import { safetyRouter } from './routes/safety';
import { jwtExpiryMs, verifyJwtToken } from './middleware/auth';
import { AuthUser } from './types';
import { handleWebSocketMessage } from './websocket/handler';
import { ConnectedSocket, roomManager } from './websocket/rooms';

export const app = express();

// Client IP for rate limiting comes from X-Forwarded-For only when the hop is a trusted proxy.
app.set('trust proxy', config.trustProxy);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '2mb' })); // corridors from the routing engine can be large
app.use(express.static('public'));

// Public routes
app.use('/', healthRouter);
app.use('/safety/otp', otpRouter);
app.use('/otp', otpRouter);
// Authenticated routes (each router enforces its own auth)
app.use('/safety', ticketRouter);
app.use('/safety/sos', sosRouter);
app.use('/sos', sosRouter);
app.use('/safety', safetyRouter);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[SafetyService] Unhandled request error:', err.message);
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'The safety service could not complete the request' });
});

export const server = http.createServer(app);

/** RFC 6455 WebSocket server sharing the HTTP port; authenticated during the upgrade. */
export const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxPayloadBytes });

interface UpgradeAuth {
  user: AuthUser;
  /** When the presented JWT expires; null for single-use tickets (checked at redemption). */
  expiresAtMs: number | null;
}

function authenticateUpgrade(request: http.IncomingMessage): UpgradeAuth | null {
  const parsed = new URL(request.url || '/', 'http://localhost');
  // 1. Single-use ticket (?ticket=...) from POST /safety/ticket
  const ticket = parsed.searchParams.get('ticket');
  if (ticket) {
    const t = redeemTicket(ticket);
    if (t) return { user: t.user, expiresAtMs: null };
  }
  // 2. JWT in Sec-WebSocket-Protocol as "bearer.<jwt>" (browser-friendly, keeps JWT out of URLs)
  const protocols = request.headers['sec-websocket-protocol'];
  if (protocols) {
    for (const part of protocols.split(',').map((p) => p.trim())) {
      if (part.startsWith('bearer.')) {
        const jwtToken = part.substring(7);
        const user = verifyJwtToken(jwtToken);
        if (user) return { user, expiresAtMs: jwtExpiryMs(jwtToken) };
      }
    }
  }
  return null;
}

/** setTimeout cannot wait longer than this (about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url || '/', 'http://localhost').pathname;
  if (pathname !== '/ws' && pathname !== '/safety/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const auth = authenticateUpgrade(request);
  if (!auth) {
    // Complete the handshake and close with 4401 (protocol §6) instead of answering HTTP 401:
    // browsers and React Native only report a refused upgrade as close 1006, which clients
    // cannot tell apart from a network drop, so they would retry an expired token forever.
    wss.handleUpgrade(request, socket, head, (ws) => ws.close(4401, 'Unauthorized: invalid or expired token'));
    return;
  }
  const { user, expiresAtMs } = auth;

  wss.handleUpgrade(request, socket, head, (ws) => {
    const s = ws as ConnectedSocket;
    // A session ends when its token does: close with 4401 so the client refreshes and rejoins.
    if (expiresAtMs !== null) {
      const expiry = setTimeout(
        () => s.close(4401, 'Token expired'),
        Math.min(MAX_TIMER_MS, Math.max(0, expiresAtMs - Date.now()))
      );
      expiry.unref();
      s.once('close', () => clearTimeout(expiry));
    }
    s.isAlive = true;
    s.user = user;
    s.rooms = new Set();
    s.messageCount = 0;
    s.lastMessageReset = Date.now();
    wss.emit('connection', s, request);
  });
});

wss.on('connection', (ws: ConnectedSocket) => {
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data: Buffer) => {
    // Rate limit: burst of 2x the per-second allowance in any 1 s window
    const now = Date.now();
    if (now - ws.lastMessageReset >= 1000) {
      ws.messageCount = 0;
      ws.lastMessageReset = now;
    }
    if (++ws.messageCount > config.rateLimitPerSec * 2) {
      ws.send(JSON.stringify({ v: 1, type: 'error', code: 'RATE_LIMIT_EXCEEDED', message: 'Too many messages per second' }));
      return;
    }
    handleWebSocketMessage(ws, data);
  });

  ws.on('close', () => roomManager.removeSocketFromAllRooms(ws));
  ws.on('error', (err) => console.error(`[WebSocket] user ${ws.user.id}:`, err.message));
});

// Heartbeat: terminate sockets that missed a pong since the previous sweep
setInterval(() => {
  for (const client of wss.clients) {
    const s = client as ConnectedSocket;
    if (!s.isAlive) {
      s.terminate();
      continue;
    }
    s.isAlive = false;
    s.ping();
  }
}, config.heartbeatIntervalMs).unref();
