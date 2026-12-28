import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config';
import { healthRouter } from './routes/health';
import {
  currentAdmin,
  ticketRouter,
  redeemTicket,
  verifyJwtToken,
  isCorporateVerified,
} from './routes/ticket';
import { otpRouter } from './routes/otp';
import { sosRouter } from './routes/sos';
import { AuthUser } from './types';
import { handleWebSocketMessage } from './websocket/handler';
import { roomManager } from './websocket/rooms';
import { trackingRouter } from './routes/tracking';
import { preferencesRouter } from './routes/preferences';
import { monitoringRouter } from './routes/monitoring';
import { ConnectedSocket as AuthenticatedSocket } from './websocket/rooms';

export const app = express();

app.use(helmet({ contentSecurityPolicy: false }));
const rawCorsOrigin = process.env.CORS_ORIGIN;
const corsOrigin =
  !rawCorsOrigin || rawCorsOrigin === '*'
    ? '*'
    : rawCorsOrigin
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);
app.use(cors({ origin: corsOrigin }));
app.use(express.json());
app.use(express.static('public'));

// Routes
app.use('/', healthRouter);
app.use('/safety', ticketRouter);
app.use('/safety/otp', otpRouter);
app.use('/otp', otpRouter);
app.use('/safety/sos', sosRouter);
app.use('/sos', sosRouter);

app.use('/safety', trackingRouter);
app.use('/safety', preferencesRouter);
app.use('/safety/admin', monitoringRouter);

export const server = http.createServer(app);

// RFC 6455 WebSocket Server
export const wss = new WebSocketServer({ noServer: true });

// Handshake verification during HTTP Upgrade
server.on('upgrade', async (request, socket, head) => {
  socket.on('error', () => socket.destroy());
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(request.url || '/', 'http://safety');
  } catch {
    socket.destroy();
    return;
  }
  const pathname = parsedUrl.pathname;

  if (pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  let user: AuthUser | null = null;

  // 1. Check ticket in query parameter
  const ticketParam = parsedUrl.searchParams.get('ticket');
  if (ticketParam) {
    const ticketData = redeemTicket(ticketParam);
    if (ticketData) {
      user = {
        id: ticketData.userId,
        sessionExpires: ticketData.sessionExpires,
        email: ticketData.email,
        role: ticketData.role,
        companyId: ticketData.companyId,
        corporateVerified: ticketData.corporateVerified === true,
      };
    }
  }

  // 2. Fallback: Check Sec-WebSocket-Protocol header (access_token, bearer.<jwt>)
  if (!user) {
    const protocols = request.headers['sec-websocket-protocol'];
    if (protocols) {
      const parts = protocols.split(',').map((p) => p.trim());
      for (const part of parts) {
        if (part.startsWith('bearer.')) {
          const token = part.substring(7);
          user = verifyJwtToken(token);
          if (user) break;
        }
      }
    }
  }

  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  // Live GPS rooms are limited to accounts that completed corporate email OTP verification.
  if (
    !isCorporateVerified(user) ||
    (user.role === 'admin' && !(await currentAdmin(user).catch(() => false))) ||
    (user.sessionExpires && user.sessionExpires <= Date.now())
  ) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    const authWs = ws as AuthenticatedSocket;
    authWs.isAlive = true;
    authWs.user = user!;
    authWs.rooms = new Set();
    authWs.messageCount = 0;
    authWs.lastMessageReset = Date.now();

    wss.emit('connection', authWs, request);
  });
});

// WebSocket Connection Lifecycle
wss.on('connection', (ws: AuthenticatedSocket) => {
  // Setup heartbeat ping-pong
  ws.isAlive = true;
  let queue = Promise.resolve();
  ws.on('error', () => ws.terminate());
  if (ws.user.role === 'admin' && ws.user.companyId)
    roomManager.joinRoom('company-admins:' + ws.user.companyId, ws);
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data: Buffer | string) => {
    // 1. Enforce payload size limit
    if (Buffer.byteLength(data.toString()) > config.maxPayloadBytes) {
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'error',
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Payload exceeded 2KB limit',
        })
      );
      return;
    }

    // 2. Enforce rate limiting
    const now = Date.now();
    if (now - ws.lastMessageReset >= 1000) {
      ws.messageCount = 0;
      ws.lastMessageReset = now;
    }
    ws.messageCount++;
    if (ws.messageCount > config.rateLimitPerSec * 2) {
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'error',
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Maximum 2 location reports per second allowed',
        })
      );
      return;
    }

    queue = queue.then(() => handleWebSocketMessage(ws, data)).catch(() => ws.close(1011));
  });

  ws.on('close', () => {
    roomManager.removeSocketFromAllRooms(ws);
  });
});

// Periodic Heartbeat check
const heartbeatInterval = setInterval(() => {
  for (const client of wss.clients) {
    const authWs = client as AuthenticatedSocket;
    if (authWs.user.sessionExpires && authWs.user.sessionExpires <= Date.now()) {
      authWs.close(4401);
      continue;
    }
    if (authWs.isAlive === false) {
      authWs.terminate();
      continue;
    }
    authWs.isAlive = false;
    authWs.ping();
  }
}, config.heartbeatIntervalMs).unref();

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});
