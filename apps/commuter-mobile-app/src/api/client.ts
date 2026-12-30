/// <reference types="vite/client" />
import { Capacitor } from '@capacitor/core';
import { User, AuthTokens, ShuttleTrip, BookingConfirmation, MyBooking, WalletBalance, Transaction, LiveVehicleTelemetry, WaitlistEntry, SeatHold, ManifestPassenger } from '../types';

function resolveApiBase(): string {
  const configured = ((import.meta as any)?.env?.VITE_API_BASE as string | undefined)?.replace(/\/+$/, '');
  if (configured) return configured;
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    return 'http://10.0.2.2:18080';
  }
  if (typeof window !== 'undefined' && window.location.hostname) {
    const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
    return window.location.port === '5173' ? `${proto}//${window.location.hostname}:18080` : '';
  }
  return 'http://localhost:18080';
}

export const API_BASE = resolveApiBase();

export function getSafetyWsUrl(ticket?: string | null): string {
  const envWsBase = (import.meta.env.VITE_SAFETY_WS_URL || import.meta.env.VITE_WS_BASE)?.replace(/\/+$/, '');
  let base: string;
  if (envWsBase) {
    base = envWsBase.endsWith('/ws') ? envWsBase : `${envWsBase}/ws`;
  } else if (Capacitor.isNativePlatform()) {
    const apiUrl = new URL(API_BASE);
    const wsProto = apiUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsHost =
      apiUrl.port === '18080' || apiUrl.port === '8080'
        ? `${apiUrl.hostname}:14400`
        : apiUrl.host;
    base = `${wsProto}//${wsHost}/ws`;
  } else {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let wsHost = window.location.host;
    try {
      const apiUrl = new URL(API_BASE, window.location.origin);
      if (apiUrl.port === '18080' || apiUrl.port === '8080') {
        wsHost = `${apiUrl.hostname}:14400`;
      } else if (window.location.port === '5173') {
        wsHost = `${window.location.hostname || 'localhost'}:14400`;
      }
    } catch {
      if (window.location.port === '5173') {
        wsHost = `${window.location.hostname || 'localhost'}:14400`;
      }
    }
    base = `${protocol}//${wsHost}/ws`;
  }
  return ticket ? `${base}?ticket=${encodeURIComponent(ticket)}` : base;
}

let inFlightRefresh: Promise<string | null> | null = null;

function hydrateTabSessionFromLocal(): void {
  if (typeof window === 'undefined') return;
  if (!sessionStorage.getItem('access_token') && localStorage.getItem('access_token')) {
    sessionStorage.setItem('access_token', localStorage.getItem('access_token')!);
    const rt = localStorage.getItem('refresh_token');
    if (rt) sessionStorage.setItem('refresh_token', rt);
    const up = localStorage.getItem('user_profile');
    if (up) sessionStorage.setItem('user_profile', up);
  }
}

function getRefreshToken(): string | null {
  hydrateTabSessionFromLocal();
  return (sessionStorage.getItem('refresh_token') || localStorage.getItem('refresh_token'))?.trim() || null;
}

function notifyAuthExpired(): void {
  clearSession();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ecocommute:auth-expired'));
  }
}

async function tryRefreshAccessToken(): Promise<string | null> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    return null;
  }

  inFlightRefresh = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (!res.ok) {
        return null;
      }
      const data = await res.json().catch(() => ({}));
      const accessToken = data?.tokens?.accessToken || data?.tokens?.access_token;
      const newRefresh = data?.tokens?.refreshToken || data?.tokens?.refresh_token;
      if (!accessToken || !newRefresh) {
        return null;
      }
      setTokens({ accessToken, refreshToken: newRefresh });
      return accessToken;
    } catch {
      return null;
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
}

export function getAccessToken(): string | null {
  hydrateTabSessionFromLocal();
  // Check sessionStorage first so different tabs in the same browser maintain completely isolated employee sessions
  const storedToken = (sessionStorage.getItem('access_token') || localStorage.getItem('access_token'))?.trim();
  if (!storedToken) return null;

  // Older sessions may have stored the complete Authorization value instead
  // of the token alone. Strip any repeated Bearer prefix before adding it below.
  const token = storedToken.replace(/^(?:Bearer\s+)+/i, '').trim();
  return token || null;
}

export function setTokens(tokens: AuthTokens, user?: User) {
  // 1. Primary tab-isolated storage
  sessionStorage.setItem('access_token', tokens.accessToken);
  sessionStorage.setItem('refresh_token', tokens.refreshToken);
  if (user) {
    sessionStorage.setItem('user_profile', JSON.stringify(user));
  }

  // 2. Also save to localStorage for persistence across single-tab reloads
  localStorage.setItem('access_token', tokens.accessToken);
  localStorage.setItem('refresh_token', tokens.refreshToken);
  if (user) {
    localStorage.setItem('user_profile', JSON.stringify(user));
  }
}

export function clearSession() {
  const currentSessionAccess = sessionStorage.getItem('access_token');
  const currentLocalAccess = localStorage.getItem('access_token');

  sessionStorage.removeItem('access_token');
  sessionStorage.removeItem('refresh_token');
  sessionStorage.removeItem('user_profile');

  // Only clear shared localStorage if it belongs to this same tab's session,
  // preserving another active user session running in a parallel tab!
  if (!currentSessionAccess || currentSessionAccess === currentLocalAccess) {
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('user_profile');
  }
}

export function getCachedUser(): User | null {
  hydrateTabSessionFromLocal();
  const raw = sessionStorage.getItem('user_profile') || localStorage.getItem('user_profile');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function request<T>(path: string, options: RequestInit = {}, _isRetry = false): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const token = getAccessToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
    });
  } catch (err: any) {
    console.warn(`[API] Network error connecting to ${url}:`, err.message);
    throw new Error('Unable to connect to the server. Please verify the API Gateway is running.');
  }

  const isAuthBypassRoute =
    path.startsWith('/auth/login') ||
    path.startsWith('/auth/register') ||
    path.startsWith('/auth/refresh');

  if (res.status === 401 && !_isRetry && !isAuthBypassRoute) {
    const refreshedToken = await tryRefreshAccessToken();
    if (refreshedToken) {
      const retryHeaders = new Headers(options.headers || {});
      retryHeaders.set('Authorization', `Bearer ${refreshedToken}`);
      return request<T>(path, { ...options, headers: retryHeaders }, true);
    }
    notifyAuthExpired();
  } else if (res.status === 401 && !isAuthBypassRoute) {
    notifyAuthExpired();
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let message = data?.error?.message || data?.message;

    // Extract validation details if available (skip for locked accounts)
    if (data?.error?.details && typeof data.error.details === 'object' && data?.error?.code !== 'ACCOUNT_LOCKED') {
      const fieldErrors = Object.entries(data.error.details)
        .filter(([key]) => key !== 'lockedUntil')
        .map(([field, errs]) => {
          if (Array.isArray(errs)) {
            return `${errs.join(', ')}`;
          }
          if (typeof errs === 'string' && errs.trim().length > 0) {
            return `${errs}`;
          }
          return '';
        })
        .filter(Boolean);

      if (fieldErrors.length > 0) {
        message = fieldErrors.join('. ');
      }
    }

    if (!message) {
      if (res.status === 404) {
        message = 'The requested service resource was not found.';
      } else if (res.status === 502 || res.status === 503) {
        message = 'Service temporarily unavailable. Please try again shortly.';
      } else {
        message = `Request failed with status ${res.status}`;
      }
    }

    const errorObj = new Error(message);
    // Most services nest the code ({ error: { code } }); the safety OTP routes return it flat ({ error: 'CODE' }).
    (errorObj as any).code = typeof data?.error === 'string' ? data.error : data?.error?.code;
    (errorObj as any).status = res.status;
    (errorObj as any).details = data?.error?.details;
    if (typeof data?.attemptsRemaining === 'number') {
      (errorObj as any).attemptsRemaining = data.attemptsRemaining;
    }
    throw errorObj;
  }

  return data as T;
}

// 1. Auth Service API
export const authApi = {
  async login(
    email: string,
    password: string
  ): Promise<{ user: User; tokens: AuthTokens }> {
    const res = await request<any>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });

    if (!res.user || !res.tokens) {
      throw new Error('Invalid login response from server');
    }

    const user: User = {
      id: res.user.id,
      email: res.user.email,
      fullName: res.user.fullName || res.user.full_name,
      phone: res.user.phone,
      companyId: res.user.companyId ?? res.user.company_id,
      companyName: res.user.companyName,
      role: res.user.role,
      verified: res.user.corporateVerified ?? res.user.verified ?? false,
    };

    const tokens: AuthTokens = {
      accessToken: res.tokens.accessToken || res.tokens.access_token,
      refreshToken: res.tokens.refreshToken || res.tokens.refresh_token,
    };

    if (!tokens.accessToken || !tokens.refreshToken) {
      throw new Error('Authentication tokens were not returned by the server');
    }

    setTokens(tokens, user);
    return { user, tokens };
  },

  async register(data: {
    fullName: string;
    email: string;
    password: string;
    companyId?: number;
    phone?: string;
    workCode?: string;
  }): Promise<{ user: User; tokens: AuthTokens }> {
    const payload: Record<string, any> = {
      fullName: data.fullName,
      email: data.email,
      password: data.password,
      role: 'employee',
    };

    if (data.companyId !== undefined) {
      payload.companyId = data.companyId;
    }
    if (data.workCode) {
      payload.workCode = data.workCode;
    }
    if (data.phone) {
      payload.phone = data.phone;
    }

    const res = await request<any>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (!res.user || !res.tokens) {
      throw new Error('Invalid registration response from server');
    }

    const user: User = {
      id: res.user.id,
      email: res.user.email,
      fullName: res.user.fullName || res.user.full_name,
      companyId: res.user.companyId ?? res.user.company_id,
      role: res.user.role,
      verified: res.user.corporateVerified ?? res.user.verified ?? false,
    };

    const tokens: AuthTokens = {
      accessToken: res.tokens.accessToken || res.tokens.access_token,
      refreshToken: res.tokens.refreshToken || res.tokens.refresh_token,
    };

    if (!tokens.accessToken || !tokens.refreshToken) {
      throw new Error('Authentication tokens were not returned by the server');
    }

    // Keep the new session: the user goes straight to corporate email verification,
    // which needs the refresh token to pick up the verified flag afterwards.
    setTokens(tokens, user);
    return { user, tokens };
  },

  /**
   * Rotates the token pair via POST /auth/refresh (which re-reads corporate_verified)
   * and reloads the profile. Call after OTP confirmation so the new access token
   * carries corporateVerified = true.
   */
  async refreshSession(): Promise<User | null> {
    const accessToken = await tryRefreshAccessToken();
    if (!accessToken) {
      return null;
    }
    return this.getMe();
  },
  
  async getMe(): Promise<User | null> {
    const cached = getCachedUser();
    if (!getAccessToken()) return cached;
    try {
      const res = await request<any>('/auth/me');
      const u = res.user || res;
      if (!u || !u.id) return cached;
      const user: User = {
        id: Number(u.id),
        email: u.email,
        fullName: u.fullName || u.full_name,
        phone: u.phone || undefined,
        companyId: Number(u.companyId ?? u.company_id ?? 1),
        companyName: u.companyName || u.company_name,
        role: u.role,
        verified: u.corporateVerified ?? u.corporate_verified ?? u.verified ?? true,
        preferences: u.preferences_json || u.preferences || {},
      };
      sessionStorage.setItem('user_profile', JSON.stringify(user));
      localStorage.setItem('user_profile', JSON.stringify(user));
      return user;
    } catch {
      return getAccessToken() ? cached : null;
    }
  },

  async updateMe(payload: {
    fullName?: string;
    phone?: string | null;
    preferences?: Record<string, any>;
  }): Promise<User> {
    const res = await request<any>('/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    const u = res.user || res;
    if (!u || !u.id) {
      throw new Error('Failed to update profile.');
    }
    const user: User = {
      id: Number(u.id),
      email: u.email,
      fullName: u.fullName || u.full_name,
      phone: u.phone || undefined,
      companyId: Number(u.companyId ?? u.company_id ?? 1),
      companyName: u.companyName || u.company_name,
      role: u.role,
      verified: u.corporateVerified ?? u.corporate_verified ?? u.verified ?? true,
      preferences: u.preferences_json || u.preferences || {},
    };
    sessionStorage.setItem('user_profile', JSON.stringify(user));
    localStorage.setItem('user_profile', JSON.stringify(user));
    return user;
  },

  async logout(): Promise<void> {
    const refreshToken = sessionStorage.getItem('refresh_token') || localStorage.getItem('refresh_token');
    try {
      if (refreshToken) {
        await request<any>('/auth/logout', {
          method: 'POST',
          body: JSON.stringify({ refreshToken }),
        });
      }
    } catch {
      // Proceed with local session teardown even if server revoke fails
    } finally {
      clearSession();
    }
  },
};

// 2. Safety & Corporate OTP API
export const safetyApi = {
  async shuttleTrip(id: number): Promise<number> {
    const result = await request<{ tripId: number }>(`/safety/shuttles/${id}`, { method: 'POST' });
    return result.tripId;
  },
  preferences(womenOnly?: boolean) {
    return request<{ womenOnly: boolean; eligible: boolean }>('/safety/preferences',
      womenOnly === undefined ? {} : { method: 'PUT', body: JSON.stringify({ womenOnly }) });
  },
  async requestOtp(email: string): Promise<{ status: string; message: string; alreadyVerified?: boolean }> {
    return await request<any>('/otp/request', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  async confirmOtp(email: string, otp: string): Promise<{ success: boolean; message: string }> {
    return await request<any>('/otp/confirm', {
      method: 'POST',
      body: JSON.stringify({ email, otp }),
    });
  },

  async triggerSos(params: {
    tripId?: number;
    lat?: number;
    lng?: number;
    note?: string;
  }): Promise<{ status: string; message: string; event: any }> {
    return await request<any>('/sos', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },

  async socketUrl(): Promise<string> {
    return getSafetyWsUrl(await safetyApi.getSafetyTicket());
  },

  async getSafetyTicket(): Promise<string> {
    const res = await request<any>('/safety/ticket', { method: 'POST' });
    return res.ticket;
  },

  async getCorridor(tripId: number, kind: 'shuttle' | 'core' = 'shuttle'): Promise<{ lat: number; lng: number }[]> {
    try {
      // Proxied through Nginx or gateway to safety service
      const res = await request<any>(`/safety/corridor/${kind === 'shuttle' ? await safetyApi.shuttleTrip(tripId) : tripId}`);
      if (Array.isArray(res.coordinates) && res.coordinates.length > 0) {
        return res.coordinates;
      }
    } catch {
      // Fallback
    }
    return [];
  },

  async getLatestTelemetry(tripId: number): Promise<{
    tripId: number;
    status: string;
    lastLocation: {
      userId: number;
      lat: number;
      lng: number;
      speed: number;
      heading: number;
      accuracy: number;
      recordedAt: string;
    } | null;
  } | null> {
    try {
      return await request<any>(`/safety/latest/${Number(tripId)}`);
    } catch {
      return null;
    }
  },
};

// 3. Booking & Route Trips API
export const bookingApi = {
  async getTrips(params?: {
    origin?: string;
    destination?: string;
    date?: string;
    seatsNeeded?: number;
    driverId?: number | 'me';
  }): Promise<ShuttleTrip[]> {
    const queryParams = new URLSearchParams();

    if (params?.origin?.trim()) {
      queryParams.set('origin', params.origin.trim());
    }

    if (params?.destination?.trim()) {
      queryParams.set('destination', params.destination.trim());
    }

    if (params?.date) {
      queryParams.set('date', params.date);
    }

    if (params?.seatsNeeded !== undefined) {
      queryParams.set('seatsNeeded', String(params.seatsNeeded));
    }

    if (params?.driverId !== undefined) {
      queryParams.set('driverId', String(params.driverId));
    }

    const query = queryParams.toString();
    const endpoint = `/trips${query ? `?${query}` : ''}`;

    // Use the shared request function.
    // It handles the API Gateway URL, JWT header and HTTP errors.
    const res = await request<{ trips?: ShuttleTrip[] }>(endpoint);

    // An empty array is a valid result: it means no trips matched.
    if (!Array.isArray(res.trips)) {
      throw new Error('Invalid trip search response received from the server.');
    }

    return res.trips;
  },


async getTripDetails(tripId: number): Promise<ShuttleTrip> {
  const numericTripId = Number(tripId);

  if (!Number.isInteger(numericTripId) || numericTripId <= 0) {
    throw new Error('Invalid trip ID.');
  }

  const res = await request<any>(`/trips/${numericTripId}`);

  if (!res.trip || !Array.isArray(res.trip.seats)) {
    throw new Error('Invalid trip details received from the server.');
  }

  return {
    ...res.trip,
    id: Number(res.trip.id),
    vehicle: {
      ...res.trip.vehicle,
      id: Number(res.trip.vehicle.id),
      capacity: Number(res.trip.vehicle.capacity),
    },
    seats: res.trip.seats.map((seat: any) => ({
      ...seat,
      id: Number(seat.id),
      row: Number(seat.row),
      col: Number(seat.col),
    })),
  };
},

  async createBooking(
    tripId: number,
    partySize: number = 1,
    seatIds?: number[],
    requireAccessible?: boolean
  ): Promise<BookingConfirmation> {
    const numericTripId = Number(tripId);
    if (!Number.isInteger(numericTripId) || numericTripId <= 0) {
      throw new Error('Invalid trip ID.');
    }

    const payload: any = { partySize: Number(partySize) };
    if (seatIds && seatIds.length > 0) {
      payload.seatIds = seatIds.map(Number);
    }
    if (requireAccessible !== undefined) {
      payload.requireAccessible = requireAccessible;
    }

    const res = await request<any>(`/trips/${numericTripId}/bookings`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (
      !res.booking ||
      !Number.isInteger(Number(res.booking.id)) ||
      !Array.isArray(res.booking.assignedSeatIds)
    ) {
      throw new Error('The server did not return a valid booking confirmation.');
    }

    return {
      id: Number(res.booking.id),
      tripId: Number(res.booking.tripId ?? res.booking.trip_id ?? numericTripId),
      userId: Number(res.booking.userId ?? res.booking.user_id),
      partySize: Number(res.booking.partySize ?? res.booking.party_size),
      status: res.booking.status,
      assignedSeatIds: res.booking.assignedSeatIds.map(Number),
      allocationType: res.booking.allocationType,
      createdAt: res.booking.createdAt ?? res.booking.created_at,
    };
  },

  async createHold(
    tripId: number,
    partySize: number,
    seatIds?: number[],
    requireAccessible?: boolean
  ): Promise<SeatHold> {
    const numericTripId = Number(tripId);
    if (!Number.isInteger(numericTripId) || numericTripId <= 0) {
      throw new Error('Invalid trip ID.');
    }

    const payload: any = { partySize: Number(partySize) };
    if (seatIds && seatIds.length > 0) {
      payload.seatIds = seatIds.map(Number);
    }
    if (requireAccessible !== undefined) {
      payload.requireAccessible = requireAccessible;
    }

    const res = await request<any>(`/trips/${numericTripId}/holds`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (!res.hold || !Number.isInteger(Number(res.hold.id))) {
      throw new Error('The server did not return a valid seat hold response.');
    }

    return {
      id: Number(res.hold.id),
      tripId: Number(res.hold.tripId ?? res.hold.trip_id ?? numericTripId),
      userId: Number(res.hold.userId ?? res.hold.user_id),
      partySize: Number(res.hold.partySize ?? res.hold.party_size),
      status: res.hold.status,
      expiresAt: res.hold.expiresAt ?? res.hold.expires_at,
      expiresInSeconds: Number(res.hold.expiresInSeconds ?? 300),
      seatIds: Array.isArray(res.hold.seatIds) ? res.hold.seatIds.map(Number) : [],
      seats: res.hold.seats,
      allocationType: res.hold.allocationType,
    };
  },

  async getHold(tripId: number, holdId: number): Promise<SeatHold> {
    const res = await request<any>(`/trips/${Number(tripId)}/holds/${Number(holdId)}`);
    if (!res.hold) throw new Error('Hold details not found.');
    return {
      id: Number(res.hold.id),
      tripId: Number(res.hold.tripId ?? res.hold.trip_id),
      userId: Number(res.hold.userId ?? res.hold.user_id),
      partySize: Number(res.hold.partySize ?? res.hold.party_size),
      status: res.hold.status,
      expiresAt: res.hold.expiresAt ?? res.hold.expires_at,
      expiresInSeconds: Number(res.hold.expiresInSeconds ?? 0),
      seatIds: Array.isArray(res.hold.seats) ? res.hold.seats.map((s: any) => Number(s.id)) : [],
      seats: res.hold.seats,
    };
  },

  async confirmHold(tripId: number, holdId: number): Promise<BookingConfirmation> {
    const res = await request<any>(`/trips/${Number(tripId)}/holds/${Number(holdId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

    if (!res.booking) {
      throw new Error('Failed to confirm seat hold.');
    }

    return {
      id: Number(res.booking.id),
      tripId: Number(res.booking.tripId ?? res.booking.trip_id ?? tripId),
      userId: Number(res.booking.userId ?? res.booking.user_id),
      partySize: Number(res.booking.partySize ?? res.booking.party_size),
      status: res.booking.status,
      assignedSeatIds: Array.isArray(res.booking.assignedSeatIds)
        ? res.booking.assignedSeatIds.map(Number)
        : [],
      createdAt: res.booking.createdAt ?? res.booking.created_at,
    };
  },

  async releaseHold(tripId: number, holdId: number): Promise<void> {
    await request<any>(`/trips/${Number(tripId)}/holds/${Number(holdId)}`, {
      method: 'DELETE',
    });
  },

  async joinWaitlist(tripId: number, partySize: number = 1): Promise<WaitlistEntry> {
    const res = await request<any>(`/trips/${Number(tripId)}/waitlist`, {
      method: 'POST',
      body: JSON.stringify({ partySize: Number(partySize) }),
    });

    if (!res.waitlist) {
      throw new Error('Failed to join waitlist.');
    }

    return {
      id: Number(res.waitlist.id),
      tripId: Number(res.waitlist.tripId ?? res.waitlist.trip_id ?? tripId),
      userId: Number(res.waitlist.userId ?? res.waitlist.user_id),
      partySize: Number(res.waitlist.partySize ?? res.waitlist.party_size),
      status: res.waitlist.status,
      position: Number(res.waitlist.position ?? 1),
      createdAt: res.waitlist.createdAt ?? res.waitlist.created_at,
    };
  },

  async getTripWaitlist(tripId: number): Promise<WaitlistEntry> {
    const res = await request<any>(`/trips/${Number(tripId)}/waitlist/me`);
    if (!res.waitlist) throw new Error('No active waitlist found for this trip.');
    return {
      id: Number(res.waitlist.id),
      tripId: Number(res.waitlist.tripId ?? res.waitlist.trip_id ?? tripId),
      userId: Number(res.waitlist.userId ?? res.waitlist.user_id),
      partySize: Number(res.waitlist.partySize ?? res.waitlist.party_size),
      status: res.waitlist.status,
      position: Number(res.waitlist.position ?? 1),
      bookingId: res.waitlist.bookingId ?? res.waitlist.booking_id,
      createdAt: res.waitlist.createdAt ?? res.waitlist.created_at,
    };
  },

  async getMyWaitlist(): Promise<WaitlistEntry[]> {
    const res = await request<any>('/trips/waitlist/me');
    if (!Array.isArray(res.waitlist)) {
      return [];
    }
    return res.waitlist.map((w: any) => ({
      id: Number(w.id),
      tripId: Number(w.tripId ?? w.trip_id),
      partySize: Number(w.partySize ?? w.party_size),
      status: w.status,
      position: Number(w.position ?? 1),
      createdAt: w.createdAt ?? w.created_at,
      departAt: w.departAt ?? w.depart_at,
      arriveAt: w.arriveAt ?? w.arrive_at,
      routeName: w.routeName ?? w.route_name,
      originName: w.originName ?? w.origin_name,
      destinationName: w.destinationName ?? w.destination_name,
      plateNo: w.plateNo ?? w.plate_no,
      vehicleType: w.vehicleType ?? w.vehicle_type,
    }));
  },

  async leaveWaitlist(tripId: number): Promise<void> {
    await request<any>(`/trips/${Number(tripId)}/waitlist/me`, {
      method: 'DELETE',
    });
  },


  async getMyBookings(): Promise<MyBooking[]> {
  const res = await request<{ bookings?: any[] }>('/bookings/me');

  if (!Array.isArray(res.bookings)) {
    throw new Error('Invalid bookings response from the server.');
  }

  return res.bookings.map((booking) => ({
    id: Number(booking.id),
    tripId: Number(booking.trip_id),
    userId: booking.user_id ? Number(booking.user_id) : undefined,
    partySize: Number(booking.party_size),
    status: booking.status,
    createdAt: booking.created_at,
    departAt: booking.depart_at,
    arriveAt: booking.arrive_at,
    routeName: booking.route_name,
    originName: booking.origin_name,
    destinationName: booking.destination_name,
    plateNo: booking.plate_no,
    vehicleType: booking.vehicle_type,
    seats: Array.isArray(booking.seats)
      ? booking.seats.map((seat: any) => ({
          id: Number(seat.id),
          label: seat.label,
        }))
      : [],
    }));
  },

  async cancelBooking(bookingId: number): Promise<void> {
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      throw new Error('Invalid booking ID.');
    }

    if (!getAccessToken()) {
      throw new Error('Your session is missing or has expired. Please sign in again before cancelling a booking.');
    }

    const res = await request<{
      success: boolean;
      message: string;
    }>(`/bookings/${bookingId}`, {
      method: 'DELETE',
    });

    if (!res.success) {
      throw new Error(
        res.message || 'The booking could not be cancelled.'
      );
    }
  },

  async hideCancelledBooking(bookingId: number): Promise<void> {
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      throw new Error('Invalid booking ID.');
    }

    if (!getAccessToken()) {
      throw new Error('Your session is missing or has expired. Please sign in again before removing a booking.');
    }

    const res = await request<{
      success: boolean;
      message: string;
    }>(`/bookings/${bookingId}/hide`, {
      method: 'POST',
    });

    if (!res.success) {
      throw new Error(
        res.message || 'The cancelled booking could not be removed from your list.'
      );
    }
  },

  async getTripManifest(tripId: number): Promise<ManifestPassenger[]> {
    const res = await request<{ tripId: number; manifest: ManifestPassenger[] }>(`/trips/${Number(tripId)}/manifest`);
    return res.manifest || [];
  },

  async boardPassenger(tripId: number, payload: { bookingId?: number; passCode?: string }): Promise<{
    success: boolean;
    bookingId: number;
    passengerName: string;
    passengerEmail?: string;
    company?: string;
    status: string;
    boardedAt?: string;
  }> {
    return await request<any>(`/trips/${Number(tripId)}/board`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getBookingPass(bookingId: number): Promise<{
    bookingId: number;
    tripId: number;
    passCode: string;
    expiresInSeconds: number;
    qrPayload: string;
    seatLabels: string[];
    routeName: string;
    departAt: string;
    passengerName: string;
    status: string;
  }> {
    return await request<any>(`/bookings/${Number(bookingId)}/pass`);
  },

  async updateTripStatus(
    tripId: number,
    status: 'boarding' | 'in_progress' | 'completed'
  ): Promise<{ trip: { id: number; status: ShuttleTrip['status']; updated_at: string } }> {
    return await request<any>(`/trips/${Number(tripId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  },
};

export interface RideOfferItem {
  id: string;
  dbId?: number;
  userId: string;
  userName?: string;
  originName?: string;
  destinationName?: string;
  origin: { lat: number; lng: number };
  destination: { lat: number; lng: number };
  timeWindowStart?: string;
  recurring?: boolean;
  womenOnly?: boolean;
  seatsAvailable?: number;
  seatsTotal?: number;
  vehicle?: string;
  tripId?: number;
  tripStatus?: 'scheduled' | 'boarding' | 'in_progress' | 'completed' | 'cancelled';
  plannedPath?: { lat: number; lng: number }[];
  matchedPassengersCount?: number;
  matchedRiders?: {
    userId: string;
    name: string;
    originName: string;
    destinationName: string;
    seats: number;
  }[];
  createdAt?: string;
}

export interface RideMatchItem {
  id?: string;
  offerId: string;
  requestId: string;
  tripId?: number;
  tripStatus?: 'scheduled' | 'boarding' | 'in_progress' | 'completed' | 'cancelled';
  driverUserId?: string;
  riderUserId?: string;
  driverName?: string;
  riderName?: string;
  originName?: string;
  destinationName?: string;
  riderOriginName?: string;
  riderDestinationName?: string;
  timeWindowStart?: string;
  directDistanceM: number;
  detourAddedM: number;
  overlapPct: number;
  co2SavedKg: number;
  status: 'proposed' | 'confirmed' | 'rejected';
  driverVehicle?: string;
  plannedPath?: { lat: number; lng: number }[];
}

export interface CarpoolTripDetails {
  id: number;
  kind: 'carpool';
  offerId?: string;
  routeName: string;
  originName: string;
  destinationName: string;
  departAt?: string;
  timeWindowStart?: string;
  status: 'scheduled' | 'boarding' | 'in_progress' | 'completed' | 'cancelled';
  driverUserId: number;
  driverName: string;
  availableSeats: number;
  vehicle: {
    id: number;
    plateNo: string;
    type: string;
    capacity: number;
  };
  stops: {
    name: string;
    stopName: string;
    seq: number;
    lat: number;
    lng: number;
  }[];
  plannedPath: { lat: number; lng: number }[];
  passengers: {
    userId: string;
    name: string;
    originName: string;
    destinationName: string;
    seats: number;
    status: string;
  }[];
}

export const routingApi = {
  async computeRoute(params: {
    origin: { lat: number; lng: number };
    destination: { lat: number; lng: number };
    waypoints?: { lat: number; lng: number }[];
    algorithm?: 'dijkstra' | 'astar' | 'bidirectional';
    mode?: 'distance' | 'time';
  }): Promise<{
    distanceM: number;
    etaSeconds: number;
    path: { lat: number; lng: number }[];
  }> {
    return await request<any>('/route', {
      method: 'POST',
      body: JSON.stringify({
        origin: params.origin,
        destination: params.destination,
        ...(params.waypoints && params.waypoints.length > 0 ? { waypoints: params.waypoints } : {}),
        algorithm: params.algorithm || 'astar',
        mode: params.mode || 'distance',
      }),
    });
  },

  async publishRide(payload: {
    type: 'offer' | 'request';
    userName?: string;
    originName?: string;
    destinationName?: string;
    origin: { lat: number; lng: number };
    destination: { lat: number; lng: number };
    timeWindowStart?: string;
    recurring?: boolean;
    womenOnly?: boolean;
    seats?: number;
    vehicle?: string;
  }) {
    return await request<any>('/rides', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async getRides(): Promise<{
    offers: RideOfferItem[];
    requests: any[];
    myOffers: RideOfferItem[];
    myMatches: RideMatchItem[];
  }> {
    try {
      const res = await request<any>('/rides');
      return {
        offers: Array.isArray(res.offers) ? res.offers : [],
        requests: Array.isArray(res.requests) ? res.requests : [],
        myOffers: Array.isArray(res.myOffers) ? res.myOffers : [],
        myMatches: Array.isArray(res.myMatches) ? res.myMatches : [],
      };
    } catch {
      return { offers: [], requests: [], myOffers: [], myMatches: [] };
    }
  },

  async joinRideOffer(
    offerId: string,
    payload?: {
      userName?: string;
      originName?: string;
      destinationName?: string;
      origin?: { lat: number; lng: number };
      destination?: { lat: number; lng: number };
      seats?: number;
      womenOnly?: boolean;
    }
  ): Promise<{
    message: string;
    match: RideMatchItem;
    tripId?: number;
    routeBoundaryPublished?: boolean;
  }> {
    return await request<any>(`/rides/${encodeURIComponent(offerId)}/join`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
  },

  async getMatches(rideId?: string): Promise<RideMatchItem[]> {
    const qs = rideId ? `?rideId=${encodeURIComponent(rideId)}` : '?mine=true';
    return (await request<{ matches: RideMatchItem[] }>(`/matches${qs}`)).matches;
  },

  async confirmMatch(offerId: string, requestId: string, tripId?: number) {
    return await request<any>('/matches/confirm', {
      method: 'POST',
      body: JSON.stringify({
        offerId,
        requestId,
        ...(tripId ? { tripId } : {}),
      }),
    });
  },

  async getCarpoolTrip(tripId: number): Promise<CarpoolTripDetails | null> {
    try {
      const res = await request<any>(`/rides/trips/${Number(tripId)}`);
      return res.trip || null;
    } catch {
      return null;
    }
  },

  async updateCarpoolTripStatus(
    tripId: number,
    status: 'boarding' | 'in_progress' | 'completed'
  ): Promise<{ message: string; trip: CarpoolTripDetails }> {
    return await request<any>(`/rides/trips/${Number(tripId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  },
};

// 4. Wallet & Carbon Emission API
const REASON_LABELS: Record<string, string> = {
  topup: 'Wallet Top-up (Corporate Subsidy)',
  trip_share: 'Carpool Trip Fair-Share Settlement',
  fuel_reimbursement: 'Eco Fuel Reimbursement',
  adjustment: 'Corporate Ledger Adjustment',
};

const DEFAULT_KM_PER_LITRE: Record<string, number> = {
  ELECTRIC: 18,
  HYBRID: 22,
  PETROL_92: 12,
  AUTO_DIESEL: 14,
};

const DEFAULT_PRICE_MINOR: Record<string, number> = {
  ELECTRIC: 8000,
  HYBRID: 33200,
  PETROL_92: 33200,
  AUTO_DIESEL: 30700,
};

export const walletApi = {
  async getBalance(): Promise<WalletBalance> {
    try {
      const res = await request<any>('/wallet/balance');
      const balanceMinor = Number(res.data?.balanceMinor ?? 0);
      const balanceLkr =
        res.data?.balanceLkr !== undefined
          ? Number(res.data.balanceLkr)
          : balanceMinor / 100;
      return {
        balanceLkr,
        balanceMinor,
        currency: res.data?.currency || 'LKR',
        co2SavedKg: Number(res.data?.co2SavedKg ?? 0),
        corporateCardLast4: res.data?.corporateCardLast4 || '',
      };
    } catch {
      return {
        balanceLkr: 0,
        balanceMinor: 0,
        currency: 'LKR',
        co2SavedKg: 0,
        corporateCardLast4: '',
      };
    }
  },

  async topup(amountLkr: number): Promise<{
    txnId: string;
    balanceLkr: number;
    balanceMinor: number;
  }> {
    const amountMinor = Math.round(Number(amountLkr) * 100);
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new Error('Top-up amount must be greater than LKR 0.');
    }
    const idempotencyKey = `topup-${Date.now()}-${
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : Math.floor(Date.now() % 1000000).toString()
    }`;
    const res = await request<any>('/wallet/topup', {
      method: 'POST',
      body: JSON.stringify({ amountMinor, idempotencyKey }),
    });
    const acc = res.data?.account || {};
    const nextMinor = Number(acc.balanceMinor ?? 0);
    return {
      txnId: res.data?.txnId || '',
      balanceMinor: nextMinor,
      balanceLkr: acc.balanceLkr !== undefined ? Number(acc.balanceLkr) : nextMinor / 100,
    };
  },

  async getFuelPrices(): Promise<Record<string, number>> {
    try {
      const res = await request<any>('/carbon/prices');
      const map: Record<string, number> = { ...DEFAULT_PRICE_MINOR };
      if (Array.isArray(res.data)) {
        for (const item of res.data) {
          if (item.fuelCode && item.priceMinorPerLitre !== undefined) {
            map[item.fuelCode] = Number(item.priceMinorPerLitre);
          }
        }
      }
      return map;
    } catch {
      return { ...DEFAULT_PRICE_MINOR };
    }
  },

  async calculateCarbon(params: {
    distanceKm: number;
    fuelType: 'PETROL_92' | 'AUTO_DIESEL' | 'HYBRID' | 'ELECTRIC' | string;
    passengers: number;
    priceMinorPerLitre?: number;
  }): Promise<{
    data: {
      fuelCostLkr: number;
      co2EmittedKg: number;
      co2AvoidedKg: number;
      reductionPct: number;
      factorSource?: string;
    };
  }> {
    const fuelTypeCode = (
      ['PETROL_92', 'AUTO_DIESEL', 'HYBRID', 'ELECTRIC'].includes(params.fuelType)
        ? params.fuelType
        : 'ELECTRIC'
    ) as 'PETROL_92' | 'AUTO_DIESEL' | 'HYBRID' | 'ELECTRIC';

    const kmPerLitre = DEFAULT_KM_PER_LITRE[fuelTypeCode] || 15;
    const priceMinorPerLitre =
      params.priceMinorPerLitre ?? DEFAULT_PRICE_MINOR[fuelTypeCode] ?? 33200;
    const passengerCount = Math.max(0, Number(params.passengers) - 1);

    const [calcRes, avoidedRes] = await Promise.all([
      request<any>('/carbon/calculate', {
        method: 'POST',
        body: JSON.stringify({
          distanceKm: Number(params.distanceKm),
          kmPerLitre,
          fuelTypeCode,
          priceMinorPerLitre,
        }),
      }),
      request<any>('/carbon/avoided', {
        method: 'POST',
        body: JSON.stringify({
          actualTrip: {
            distanceKm: Number(params.distanceKm),
            kmPerLitre,
            fuelTypeCode,
            passengerCount,
          },
          driverSoloDistanceKm: Number(params.distanceKm),
          passengers: Array.from({ length: passengerCount }, (_, i) => ({
            userId: i + 1,
            soloDistanceKm: Number(params.distanceKm),
          })),
        }),
      }),
    ]);

    return {
      data: {
        fuelCostLkr: Number(calcRes.data?.fuelCostLkr ?? 0),
        co2EmittedKg: Number(calcRes.data?.co2EmittedKg ?? 0),
        co2AvoidedKg: Number(
          avoidedRes.data?.co2AvoidedKg ??
            avoidedRes.data?.avoidedKg ??
            avoidedRes.data?.netAvoidedKg ??
            0
        ),
        reductionPct: Number(avoidedRes.data?.reductionPct ?? 0),
        factorSource: calcRes.data?.factorSource,
      },
    };
  },

  async calculateFairSplit(params: {
    totalDistanceKm: number;
    fuelCostMinor: number;
    riderDetoursKm: { riderId: number; directDistanceKm: number; detourDistanceKm: number }[];
  }) {
    return await request<any>('/fair-split/calculate', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },

  async getTransactions(): Promise<Transaction[]> {
    try {
      const res = await request<any>('/wallet/transactions');
      const entries = Array.isArray(res.data?.entries) ? res.data.entries : [];
      return entries.map((entry: any) => {
        const direction = String(entry.direction || 'DEBIT').toUpperCase();
        const amountMinor = Number(entry.amountMinor ?? entry.amount_minor ?? 0);
        const reason = String(entry.reason || 'adjustment');
        const createdAt = entry.createdAt || entry.created_at;
        let formattedDate = '';
        if (createdAt) {
          try {
            formattedDate = new Date(createdAt).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            });
          } catch {
            formattedDate = String(createdAt);
          }
        }
        return {
          id: Number(entry.id),
          type: direction === 'CREDIT' ? 'credit' : 'debit',
          amount: amountMinor / 100,
          description:
            REASON_LABELS[reason] ||
            (entry.tripId ? `Trip #${entry.tripId} Settlement` : reason),
          timestamp: formattedDate,
        };
      });
    } catch {
      return [];
    }
  },
};

