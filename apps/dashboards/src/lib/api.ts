'use client';

export const API_BASE_URL =
  process.env.NEXT_PUBLIC_ANALYTICS_API_URL ||
  (typeof window !== 'undefined' && window.location.port === '3005'
    ? window.location.protocol + '//' + window.location.hostname + ':18080' : '');

export const TOKEN_STORAGE_KEY = 'ec_dashboard_token';
export const USER_STORAGE_KEY = 'ec_dashboard_user';
export const AUTH_EXPIRED_EVENT = 'ec-dashboard-auth-expired';

export interface DashboardUser {
  id: number;
  email: string;
  fullName: string;
  role: 'employee' | 'driver' | 'admin' | 'policymaker';
  companyId: number | null;
  companyName?: string | null;
  corporateVerified: boolean;
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(message: string, status: number, code = 'API_ERROR', details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function getStoredUser(): DashboardUser | null {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem(USER_STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DashboardUser;
  } catch {
    return null;
  }
}

export function saveSession(token: string, user: DashboardUser): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(TOKEN_STORAGE_KEY, token);
  localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
}

export function clearSession(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  localStorage.removeItem(USER_STORAGE_KEY);
}

function normalizeUser(raw: Record<string, any>): DashboardUser {
  return {
    id: Number(raw.id),
    email: String(raw.email || ''),
    fullName: String(raw.fullName ?? raw.full_name ?? ''),
    role: raw.role,
    companyId: raw.companyId ?? raw.company_id ?? null,
    companyName: raw.companyName ?? raw.company_name ?? null,
    corporateVerified: Boolean(raw.corporateVerified ?? raw.corporate_verified),
  };
}

export async function apiFetch<T = any>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers,
  });

  if (response.status === 401) {
    clearSession();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
    }
  }

  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;

  if (!response.ok) {
    const errMsg =
      payload?.error?.message ||
      payload?.message ||
      `Request failed with HTTP ${response.status}`;
    const errCode = payload?.error?.code || payload?.error || 'HTTP_ERROR';
    throw new ApiError(errMsg, response.status, String(errCode), payload?.error?.details);
  }

  return payload as T;
}

export function safeCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function downloadCsvFile(filename: string, headers: string[], rows: unknown[][]): void {
  const headerLine = headers.map((h) => safeCsvCell(h)).join(',');
  const bodyLines = rows.map((row) => row.map((cell) => safeCsvCell(cell)).join(','));
  const csvText = [headerLine, ...bodyLines].join('\n');
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export interface AnalyticsSummaryResponse {
  companyId: number;
  period: { from: string; to: string };
  kpis: {
    totalTrips: number;
    totalRiders: number;
    totalDistanceKm: number;
    avgOccupancy: number;
    seatUtilisationPct: number;
    fuelReimbursedMinor: number;
    fuelReimbursedLkr: number;
    totalCo2AvoidedKg: number;
    treeEquivalentSaved: number;
  };
}

export interface DepartmentBreakdownItem {
  department: string;
  totalTrips: number;
  totalRiders: number;
  totalDistanceKm: number;
  totalCo2AvoidedKg: number;
}

export interface ZoneBreakdownItem {
  originZoneId: number | null;
  originZoneName: string | null;
  destZoneId: number | null;
  destZoneName: string | null;
  totalTrips: number;
  totalDistanceKm: number;
  totalCo2AvoidedKg: number;
}

export interface MonthlyCo2SeriesItem {
  month: string;
  co2Kg: number;
  co2AvoidedKg: number;
  completedTrips: number;
}

export interface EmployeeRosterItem {
  id: number;
  fullName: string;
  email: string;
  role: string;
  phone: string | null;
  corporateVerified: boolean;
  createdAt: string;
  activeBookingsCount: number;
}

export interface ConsentSettings {
  companyId: number;
  companyName: string;
  emailDomains: string[];
  sharedForUrbanPlanning: boolean;
  consentedAt: string | null;
  updatedAt: string | null;
}

export interface PrivacyBudgetStatus {
  principalId: string;
  dataset: string;
  maxBudget: number;
  spentBudget: number;
  remainingBudget: number;
}

export interface NoiseProfile {
  epsilon: number;
  sensitivity: number;
  scaleB: number;
  variance: number;
  errorBound95: number;
}

export interface GovFlowItem {
  originZoneId: number;
  originZoneName: string;
  destZoneId: number;
  destZoneName: string;
  isSuppressed: boolean;
  displayCount: number | string;
  noisyCount?: number;
}

export interface GovFlowsResult {
  data: {
    differentialPrivacy: {
      epsilon: number;
      mechanism: string;
      contributionCapC: number;
      noiseProfile: NoiseProfile;
    };
    kAnonymity: {
      kThreshold: number;
      totalPairs: number;
      releasedPairs: number;
      suppressedPairs: number;
      utilityLossPct: number;
    };
    flows: GovFlowItem[];
  };
  meta: {
    isCached: boolean;
    budget: PrivacyBudgetStatus;
  };
}

export interface AdminStats {
  activeVehicles: number;
  totalFleetCapacity: number;
  scheduledTripsToday: number;
  activeTripsToday: number;
  completedTripsToday: number;
  cancelledTripsToday: number;
  totalTripsToday: number;
  averageOccupancyRate: number;
  waitlistQueue: number;
}

export interface AdminTripItem {
  id: number;
  routeId: number;
  routeName: string;
  originName: string;
  destinationName: string;
  vehicle: {
    id: number;
    plateNo: string;
    type: string;
    capacity: number;
    active: boolean;
  };
  driver: {
    id: number;
    name: string;
    email: string;
    licenceNo: string;
  } | null;
  departAt: string;
  arriveAt: string;
  bookingCutoffAt: string;
  status: string;
  version: number;
  capacity: number;
  bookedSeats: number;
  availableSeats: number;
  occupancyRate: number;
  passengerCount: number;
  waitlistCount: number;
}

export interface TripManifestEntry {
  bookingId: number;
  userId: number;
  passengerName: string;
  passengerEmail: string;
  passengerGender: string | null;
  partySize: number;
  bookingStatus: string;
  bookedAt: string;
  assignedSeats: Array<{
    seatId: number;
    label: string;
    row: number;
    col: number;
    isAccessible: boolean;
    isWindow: boolean;
    isAisle: boolean;
  }>;
}

export interface TripManifestResponse {
  trip: {
    id: number;
    status: string;
    departAt: string;
    arriveAt: string;
    routeName: string;
    originName: string;
    destinationName: string;
    plateNo: string;
    vehicleType: string;
    capacity: number;
    driverName: string | null;
  };
  metrics: {
    capacity: number;
    occupiedSeats: number;
    totalPassengers: number;
  };
  manifest: TripManifestEntry[];
}

export interface VehicleItem {
  id: number;
  company_id: number | null;
  plate_no: string;
  type: string;
  capacity: number;
  active: boolean;
  created_at: string;
}

export interface DriverItem {
  id: number;
  userId: number;
  fullName: string;
  email: string;
  licenceNo: string;
  gender: string | null;
  active: boolean;
}

export interface RouteItem {
  id: number;
  name: string;
  originName: string;
  destinationName: string;
  distanceM: number | null;
  estimatedDurationS: number | null;
  active: boolean;
}

export const authApi = {
  async login(email: string, password: string): Promise<{ user: DashboardUser; accessToken: string }> {
    const res = await apiFetch<{ user: Record<string, any>; tokens: { accessToken: string } }>(
      '/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }
    );
    const user = normalizeUser(res.user);
    saveSession(res.tokens.accessToken, user);
    return { user, accessToken: res.tokens.accessToken };
  },

  async me(): Promise<DashboardUser> {
    const res = await apiFetch<{ user: Record<string, any> }>('/auth/me');
    const user = normalizeUser(res.user);
    const token = getStoredToken();
    if (token) {
      saveSession(token, user);
    }
    return user;
  },
};

export const analyticsApi = {
  async getSummary(params?: { from?: string; to?: string }): Promise<AnalyticsSummaryResponse> {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiFetch<{ data: AnalyticsSummaryResponse }>(`/analytics/summary${suffix}`);
    return res.data;
  },

  async getByDepartment(params?: { from?: string; to?: string }): Promise<{
    companyId: number;
    departments: DepartmentBreakdownItem[];
  }> {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiFetch<{
      data: { companyId: number; departments: DepartmentBreakdownItem[] };
    }>(`/analytics/by-department${suffix}`);
    return res.data;
  },

  async getTimeseries(granularity: 'day' | 'month' = 'month'): Promise<{
    companyId: number;
    granularity: string;
    series: MonthlyCo2SeriesItem[];
  }> {
    const res = await apiFetch<{
      data: { companyId: number; granularity: string; series: MonthlyCo2SeriesItem[] };
    }>(`/analytics/timeseries?granularity=${granularity}`);
    return res.data;
  },

  async getByZone(): Promise<{ companyId: number; zones: ZoneBreakdownItem[] }> {
    const res = await apiFetch<{ data: { companyId: number; zones: ZoneBreakdownItem[] } }>(
      '/analytics/by-zone'
    );
    return res.data;
  },

  async getEmployees(): Promise<{
    companyId: number;
    companyName: string | null;
    employees: EmployeeRosterItem[];
  }> {
    const res = await apiFetch<{
      data: { companyId: number; companyName: string | null; employees: EmployeeRosterItem[] };
    }>('/analytics/employees');
    return res.data;
  },

  async getConsent(): Promise<ConsentSettings> {
    const res = await apiFetch<{ data: ConsentSettings }>('/analytics/consent');
    return res.data;
  },

  async updateConsent(sharedForUrbanPlanning: boolean): Promise<void> {
    await apiFetch('/analytics/consent', {
      method: 'PUT',
      body: JSON.stringify({ sharedForUrbanPlanning }),
    });
  },

  async downloadExportCsv(): Promise<void> {
    const token = getStoredToken();
    const res = await fetch(`${API_BASE_URL}/analytics/export?format=csv`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 401) {
      clearSession();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
      }
      throw new ApiError('Session expired. Please sign in again.', 401, 'UNAUTHORIZED');
    }
    if (!res.ok) {
      throw new ApiError(`Failed to export CSV (HTTP ${res.status})`, res.status, 'EXPORT_ERROR');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ecocommute_esg_export_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  },
};

export const govApi = {
  async getBudget(): Promise<PrivacyBudgetStatus> {
    const res = await apiFetch<{ data: PrivacyBudgetStatus }>('/gov/budget');
    return res.data;
  },

  async getNoiseProfile(epsilon: number, sensitivity = 2.0): Promise<NoiseProfile> {
    const res = await apiFetch<{ data: NoiseProfile }>(
      `/gov/noise-profile?epsilon=${encodeURIComponent(epsilon)}&sensitivity=${encodeURIComponent(sensitivity)}`
    );
    return res.data;
  },

  async getFlows(params: {
    epsilon: number;
    k: number;
    from?: string;
    to?: string;
  }): Promise<GovFlowsResult> {
    const qs = new URLSearchParams({
      epsilon: String(params.epsilon),
      k: String(params.k),
    });
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    return apiFetch<GovFlowsResult>(`/gov/flows?${qs.toString()}`);
  },
};

export const adminFleetApi = {
  async getStats(): Promise<AdminStats> {
    const res = await apiFetch<{ stats: AdminStats }>('/admin/stats');
    return res.stats;
  },

  async getTrips(params?: { status?: string; search?: string }): Promise<AdminTripItem[]> {
    const qs = new URLSearchParams();
    if (params?.status && params.status !== 'all') qs.set('status', params.status);
    if (params?.search) qs.set('search', params.search);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiFetch<{ trips: AdminTripItem[] }>(`/admin/trips${suffix}`);
    return res.trips || [];
  },

  async getTripManifest(tripId: number): Promise<TripManifestResponse> {
    return apiFetch<TripManifestResponse>(`/admin/trips/${tripId}/manifest`);
  },

  async dispatchTrip(
    tripId: number,
    payload: { status?: string; driverId?: number | null; vehicleId?: number; reason?: string }
  ): Promise<void> {
    await apiFetch(`/admin/trips/${tripId}/dispatch`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  async getDrivers(): Promise<DriverItem[]> {
    const res = await apiFetch<{ drivers: DriverItem[] }>('/admin/drivers');
    return res.drivers || [];
  },

  async getRoutes(): Promise<RouteItem[]> {
    const res = await apiFetch<{ routes: RouteItem[] }>('/admin/routes');
    return res.routes || [];
  },

  async getVehicles(): Promise<VehicleItem[]> {
    const res = await apiFetch<{ vehicles: VehicleItem[] }>('/vehicles');
    return res.vehicles || [];
  },

  async createVehicle(payload: {
    plateNo: string;
    type: string;
    capacity: number;
    companyId?: number;
  }): Promise<VehicleItem> {
    const res = await apiFetch<{ vehicle: VehicleItem }>('/vehicles', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.vehicle;
  },
};

export const safetyApi = {
  async getActiveSos(): Promise<{ count: number; events: any[] }> {
    return apiFetch<{ count: number; events: any[] }>('/sos/active');
  },
};
