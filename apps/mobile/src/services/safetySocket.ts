import { GpsFix, isTerminalClose, locationMessage, reconnectDelayMs, shouldSendFix } from '../lib/tracking';

/**
 * Client for the Module 4 safety WebSocket (docs/websocket-protocol-v1.md, v1):
 * authenticates with the `bearer.<jwt>` subprotocol, joins a shuttle trip room, streams GPS
 * fixes (max 1/s), surfaces server alerts, and reconnects with exponential backoff.
 *
 * Session expiry: the server closes with 4401 when the access token is invalid or expires
 * (15 min TTL). The socket then asks `refreshToken` for a new one and rejoins; only if the
 * session itself is gone does tracking stop.
 * Half-open connections: while joined it sends a protocol `ping` every `heartbeatMs` and treats
 * `pongTimeoutMs` of silence as a dropped connection.
 *
 * WebSocket constructor, clock and timers are injected so the protocol logic is unit-testable.
 */

export type SocketStatus = 'idle' | 'connecting' | 'joined' | 'reconnecting' | 'refused' | 'ended';

export interface SafetyServerMessage {
  v?: number;
  type: string;
  [key: string]: unknown;
}

export interface SafetySocketEvents {
  onStatus?: (status: SocketStatus, detail?: string) => void;
  /** Core (safety) trip id resolved from the shuttle trip on `joined`. */
  onJoined?: (coreTripId: number, message: SafetyServerMessage) => void;
  /** anomaly, admin_alert, sos, sos_status, trip_end, error … */
  onServerMessage?: (message: SafetyServerMessage) => void;
}

interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: { data: any }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: any) => void) | null;
}

export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike;

/**
 * Outcome of a token refresh: 'refreshed' (a new access token is in place), 'expired' (the
 * session is over; sign in again) or 'unavailable' (could not reach auth now; retry later).
 */
export type RefreshResult = 'refreshed' | 'expired' | 'unavailable';

export interface SafetySocketDeps {
  WebSocketImpl: WebSocketCtor;
  refreshToken?: () => Promise<RefreshResult>;
  /** Protocol ping interval while joined; 0 disables the heartbeat. Default 25 s. */
  heartbeatMs?: number;
  /** Silence after a ping that counts as a dead connection. Default 10 s. */
  pongTimeoutMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
}

const OPEN = 1;
/** Local close code for a connection that stopped answering heartbeats (4000-4999 is app-defined). */
export const HEARTBEAT_TIMEOUT_CODE = 4000;

export class SafetySocket {
  private ws: WebSocketLike | null = null;
  private status: SocketStatus = 'idle';
  private coreTripId: number | null = null;
  private attempt = 0;
  private reconnectTimer: unknown = null;
  private lastSentAt: number | null = null;
  private stopped = true;
  /** Set after a successful token refresh until the next join, so a bad token cannot loop. */
  private refreshedSinceJoin = false;
  private heartbeatTimer: unknown = null;
  private pongTimer: unknown = null;
  private readonly heartbeatMs: number;
  private readonly pongTimeoutMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly random: () => number;

  constructor(
    private readonly url: string,
    private readonly getToken: () => string | null,
    private readonly shuttleTripId: number,
    private readonly events: SafetySocketEvents,
    private readonly deps: SafetySocketDeps
  ) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.random = deps.random ?? Math.random;
    this.heartbeatMs = deps.heartbeatMs ?? 25_000;
    this.pongTimeoutMs = deps.pongTimeoutMs ?? 10_000;
  }

  get currentStatus(): SocketStatus {
    return this.status;
  }

  get tripId(): number | null {
    return this.coreTripId;
  }

  start(): void {
    this.stopped = false;
    this.attempt = 0;
    this.open();
  }

  /** Deliberate stop: closes with 1000 and never reconnects. */
  stop(): void {
    this.stopped = true;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) this.clearTimer(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close(1000, 'Tracking stopped');
      } catch {
        // already closed
      }
    }
    this.setStatus('idle');
  }

  /** Sends a fix if joined and the rate limit allows. Returns true when it was sent. */
  sendFix(fix: GpsFix): boolean {
    if (this.status !== 'joined' || this.coreTripId === null || !this.ws || this.ws.readyState !== OPEN) return false;
    const t = this.now();
    if (!shouldSendFix(this.lastSentAt, t)) return false;
    this.ws.send(JSON.stringify(locationMessage(this.coreTripId, fix)));
    this.lastSentAt = t;
    return true;
  }

  private open(): void {
    const token = this.getToken();
    if (!token) {
      this.stopped = true;
      this.setStatus('refused', 'Not signed in');
      return;
    }
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const ws = new this.deps.WebSocketImpl(this.url, [`bearer.${token}`]);
    this.ws = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ v: 1, type: 'join', shuttleTripId: this.shuttleTripId }));
    };

    ws.onmessage = (ev) => {
      let msg: SafetyServerMessage;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      // Any traffic proves the connection is alive.
      this.clearPongTimer();
      if (msg.type === 'pong') return;
      if (msg.type === 'joined' && typeof msg.tripId === 'number') {
        this.coreTripId = msg.tripId;
        this.attempt = 0;
        this.refreshedSinceJoin = false;
        this.setStatus('joined');
        this.startHeartbeat();
        this.events.onJoined?.(msg.tripId, msg);
        if (msg.tripStatus === 'completed') this.finish('Trip has already ended');
        return;
      }
      if (msg.type === 'error' && (msg.code === 'TRIP_NOT_FOUND' || msg.code === 'TRIP_COMPLETED')) {
        this.events.onServerMessage?.(msg);
        this.finish(String(msg.message ?? msg.code));
        return;
      }
      this.events.onServerMessage?.(msg);
      if (msg.type === 'trip_end') this.finish('Trip ended');
    };

    ws.onerror = () => {
      // onclose follows; reconnection is decided there.
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      if (this.stopped) return;
      if (ev.code === 4401 && this.deps.refreshToken && !this.refreshedSinceJoin) {
        this.renewSession();
        return;
      }
      if (isTerminalClose(ev.code)) {
        this.stopped = true;
        this.setStatus(ev.code === 1000 ? 'ended' : 'refused', ev.reason || `Closed (${ev.code})`);
        return;
      }
      this.scheduleReconnect();
    };
  }

  /** 4401: get a fresh access token, then rejoin straight away. */
  private renewSession(): void {
    this.setStatus('reconnecting', 'Renewing session…');
    this.deps.refreshToken!()
      .catch((): RefreshResult => 'unavailable')
      .then((result) => {
        if (this.stopped) return;
        if (result === 'refreshed') {
          this.refreshedSinceJoin = true;
          this.open();
        } else if (result === 'expired') {
          this.stopped = true;
          this.setStatus('refused', 'Session expired: sign in again to keep tracking');
        } else {
          this.scheduleReconnect(); // auth unreachable: the next attempt gets 4401 and retries the refresh
        }
      });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.armHeartbeat();
  }

  private armHeartbeat(): void {
    if (this.heartbeatMs <= 0) return;
    this.heartbeatTimer = this.setTimer(() => {
      this.heartbeatTimer = null;
      const ws = this.ws;
      if (this.stopped || !ws || ws.readyState !== OPEN) return;
      ws.send(JSON.stringify({ v: 1, type: 'ping' }));
      if (this.pongTimer === null) {
        this.pongTimer = this.setTimer(() => {
          this.pongTimer = null;
          this.dropDeadConnection();
        }, this.pongTimeoutMs);
      }
      this.armHeartbeat();
    }, this.heartbeatMs);
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) this.clearTimer(this.pongTimer);
    this.pongTimer = null;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) this.clearTimer(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.clearPongTimer();
  }

  /** No reply to a ping: the OS may never report this socket closed, so drop it ourselves. */
  private dropDeadConnection(): void {
    const ws = this.ws;
    this.ws = null;
    this.stopHeartbeat();
    if (ws) {
      ws.onclose = null;
      try {
        ws.close(HEARTBEAT_TIMEOUT_CODE, 'Heartbeat timeout');
      } catch {
        // already closed
      }
    }
    if (!this.stopped) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const delay = reconnectDelayMs(this.attempt, this.random);
    this.attempt += 1;
    this.setStatus('reconnecting', `Retrying in ${Math.round(delay / 1000)} s`);
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.open();
    }, delay);
  }

  private finish(reason: string): void {
    this.stopped = true;
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close(1000, 'Trip ended');
      } catch {
        // already closed
      }
    }
    this.setStatus('ended', reason);
  }

  private setStatus(status: SocketStatus, detail?: string): void {
    this.status = status;
    this.events.onStatus?.(status, detail);
  }
}
