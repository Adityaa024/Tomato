import { clearSession, getStoredToken } from '@/lib/auth';
import type {
  ActorOrder,
  AdminOrder,
  AdminRider,
  AdminRiderAnalyticsResponse,
  AuthTokenResponse,
  AuthUser,
  DatePreset,
  DemandHeatmapResponse,
  DemoAdminIncidentItem,
  DemoAdminOrderItem,
  DemoAdminRiderItem,
  DemoAdminSessionResponse,
  DemoAdminSnapshot,
  IncidentAnalysisResponse,
  IncidentDetailResponse,
  IncidentItem,
  IncidentSeverity,
  IncidentState,
  NotificationItem,
  OpsSnapshot,
  OrderDispatchExplanation,
  OrderStatus,
  RecoveryEventItem,
  RestaurantInfo,
  RiderHistoryResponse,
  RiderHotspotsResponse,
  RiderOfferItem,
  RiderPerformanceResponse,
  RiderSummary,
  SimStatus,
  SupportAskResponse,
} from '@/types/api';

export const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL !== undefined && import.meta.env.VITE_API_BASE_URL !== ''
    ? import.meta.env.VITE_API_BASE_URL
    : import.meta.env.DEV
      ? 'http://localhost:3000'
      : ''
).replace(/\/$/, '');

let globalAuthExpiredHandler: (() => void) | null = null;
export function setAuthExpiredHandler(fn: (() => void) | null): void {
  globalAuthExpiredHandler = fn;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSec?: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSec?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
    this.details = details;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  signal?: AbortSignal;
}

async function apiRequest<T>(path: string, opts: RequestOptions & { headers?: Record<string, string>; tokenOverride?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (opts.tokenOverride) {
    headers.Authorization = `Bearer ${opts.tokenOverride}`;
  } else if (opts.auth !== false) {
    const token = getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });

  if (res.status === 401 && opts.auth !== false) {
    clearSession();
    globalAuthExpiredHandler?.();
  }

  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const errObj = json?.error as {
      code?: string;
      message?: string;
      details?: Record<string, unknown>;
    } | undefined;
    const retryHeader = res.headers.get('retry-after');
    const retryAfterSec = retryHeader ? Number(retryHeader) : undefined;
    throw new ApiError(
      res.status,
      errObj?.code ?? `HTTP_${res.status}`,
      errObj?.message || res.statusText || `Request failed (HTTP ${res.status})`,
      Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
      errObj?.details,
    );
  }

  return json as T;
}

export const api = {
  health: (signal?: AbortSignal) =>
    apiRequest<{ status: string; uptime_seconds: number }>('/health', { auth: false, signal }),

  ready: (signal?: AbortSignal) =>
    apiRequest<{
      status: string;
      checks: { postgres: boolean; valkey: boolean; worker: boolean };
    }>('/ready', { auth: false, signal }),

  login: (email: string, password: string) =>
    apiRequest<AuthTokenResponse>('/api/auth/login', {
      method: 'POST',
      auth: false,
      body: { email, password },
    }),

  me: (tokenOverride?: string) => apiRequest<AuthUser>('/api/auth/me', { tokenOverride }),

  register: (payload: {
    email: string;
    password: string;
    name: string;
    role: 'customer' | 'restaurant' | 'rider';
    restaurant_name?: string;
    lat?: number;
    lng?: number;
    rider_capacity?: number;
  }) =>
    apiRequest<AuthTokenResponse>('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: payload,
    }),

  getRestaurants: (
    opts?: { ids?: string[]; nearLat?: number; nearLng?: number; radiusKm?: number },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (opts?.ids && opts.ids.length > 0) params.set('ids', opts.ids.join(','));
    if (opts?.nearLat !== undefined) params.set('near_lat', String(opts.nearLat));
    if (opts?.nearLng !== undefined) params.set('near_lng', String(opts.nearLng));
    if (opts?.radiusKm !== undefined) params.set('radius_km', String(opts.radiusKm));
    const qs = params.toString();
    return apiRequest<{ restaurants: RestaurantInfo[] }>(`/api/restaurants${qs ? `?${qs}` : ''}`, { signal });
  },

  listMyOrders: (limit = 50, status?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status) params.set('status', status);
    return apiRequest<{ orders: ActorOrder[] }>(`/api/orders?${params.toString()}`, { signal });
  },

  createOrder: (
    idempotencyKey: string,
    payload: {
      restaurant_id: string;
      total: number;
      delivery: { lat: number; lng: number; address?: string };
      note?: string;
    },
  ) =>
    apiRequest<Partial<ActorOrder> & { id: string; status: OrderStatus; total: number }>('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: payload,
    }),

  updateOrderStatus: (orderId: string, status: OrderStatus, reason?: string) =>
    apiRequest<ActorOrder>(`/api/orders/${orderId}/status`, {
      method: 'POST',
      body: reason ? { status, reason } : { status },
    }),

  evalPayOrder: (orderId: string) =>
    apiRequest<{
      received: boolean;
      event_id: string;
      order_id: string;
      duplicate: boolean;
      payment_status: string;
      order_status?: string;
    }>(`/api/eval/orders/${orderId}/pay`, { method: 'POST' }),

  getRiderSummary: (riderId: string, signal?: AbortSignal) =>
    apiRequest<RiderSummary>(`/api/riders/${riderId}/summary`, { signal }),

  updateRiderLocation: (
    riderId: string,
    coords: { lat: number; lng: number; speed_mps?: number; heading?: number; accuracy_m?: number },
  ) =>
    apiRequest<{
      ok: boolean;
      rider_id: string;
      received_at_ms: number;
      is_online: boolean;
      reconnected: boolean;
    }>(`/api/riders/${riderId}/location`, { method: 'POST', body: coords }),

  setRiderAvailability: (riderId: string, acceptingOffers: boolean) =>
    apiRequest<{ rider_id: string; accepting_offers: boolean; woken_orders: number }>(
      `/api/riders/${riderId}/availability`,
      { method: 'POST', body: { accepting_offers: acceptingOffers } },
    ),

  getRiderHistory: (
    riderId: string,
    opts?: {
      filter?: 'all' | 'delivered' | 'batched' | 'cancelled' | 'reassigned';
      search?: string;
      page?: number;
      limit?: number;
      preset?: DatePreset;
      from?: string;
      to?: string;
    },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (opts?.filter) params.set('filter', opts.filter);
    if (opts?.search) params.set('search', opts.search);
    if (opts?.page) params.set('page', String(opts.page));
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.preset) params.set('preset', opts.preset);
    if (opts?.from) params.set('from', opts.from);
    if (opts?.to) params.set('to', opts.to);
    const qs = params.toString();
    return apiRequest<RiderHistoryResponse>(
      `/api/riders/${riderId}/history${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },

  getRiderPerformance: (
    riderId: string,
    opts?: { preset?: DatePreset; from?: string; to?: string; tz?: 'Asia/Kolkata' | 'UTC' },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (opts?.preset) params.set('preset', opts.preset);
    if (opts?.from) params.set('from', opts.from);
    if (opts?.to) params.set('to', opts.to);
    if (opts?.tz) params.set('tz', opts.tz);
    const qs = params.toString();
    return apiRequest<RiderPerformanceResponse>(
      `/api/riders/${riderId}/performance${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },

  getAdminRiderAnalytics: (
    opts?: {
      preset?: DatePreset;
      from?: string;
      to?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (opts?.preset) params.set('preset', opts.preset);
    if (opts?.from) params.set('from', opts.from);
    if (opts?.to) params.set('to', opts.to);
    if (opts?.search) params.set('search', opts.search);
    if (opts?.page) params.set('page', String(opts.page));
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiRequest<AdminRiderAnalyticsResponse>(
      `/api/admin/riders/analytics${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },

  downloadCsv: async (path: string, filename: string): Promise<void> => {
    const token = getStoredToken();
    const res = await fetch(`${API_BASE_URL}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      throw new ApiError(res.status, `HTTP_${res.status}`, `Export failed (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  getRiderOffers: (riderId: string, signal?: AbortSignal) =>
    apiRequest<{ offers: RiderOfferItem[] }>(`/api/riders/${riderId}/offers`, { signal }),

  getRiderHotspots: (riderId: string, signal?: AbortSignal) =>
    apiRequest<RiderHotspotsResponse>(`/api/riders/${riderId}/hotspots`, { signal }),

  acceptRiderOffer: (riderId: string, offerId: string) =>
    apiRequest<{
      offer_id: string;
      order_id: string;
      assignment_id: string;
      rider_id: string;
      order_status: OrderStatus;
      dispatch_status: string;
      batch_id?: string | null;
      accepted_at: string;
    }>(`/api/riders/${riderId}/offers/${offerId}/accept`, { method: 'POST' }),

  declineRiderOffer: (riderId: string, offerId: string) =>
    apiRequest<{ offer_id: string; order_id: string; rider_id: string; offer_state: string }>(
      `/api/riders/${riderId}/offers/${offerId}/decline`,
      { method: 'POST' },
    ),

  getOrders: (limit = 150, status?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status) params.set('status', status);
    return apiRequest<{ orders: AdminOrder[] }>(`/api/admin/orders?${params.toString()}`, {
      signal,
    });
  },

  getRiders: (limit = 250, signal?: AbortSignal) =>
    apiRequest<{ riders: AdminRider[] }>(`/api/admin/riders?limit=${limit}`, { signal }),

  getOpsSnapshot: (signal?: AbortSignal) =>
    apiRequest<OpsSnapshot>('/api/admin/ops/snapshot', { signal }),

  getDemandHeatmap: (refresh = false, signal?: AbortSignal) =>
    apiRequest<DemandHeatmapResponse>(
      `/api/admin/demand/heatmap${refresh ? '?refresh=true' : ''}`,
      { signal },
    ),

  getRecoveryEvents: (limit = 30, signal?: AbortSignal) =>
    apiRequest<{ events: RecoveryEventItem[] }>(`/api/admin/recovery/events?limit=${limit}`, {
      signal,
    }),

  getOrderDispatchExplanation: (orderId: string, signal?: AbortSignal) =>
    apiRequest<OrderDispatchExplanation>(`/api/admin/orders/${orderId}/dispatch-explanation`, {
      signal,
    }),

  reassignOrder: (orderId: string, reason = 'ADMIN_CONSOLE_REASSIGN') =>
    apiRequest<{ order_id: string; status: string; dispatch_status: string; version: number }>(
      `/api/admin/orders/${orderId}/reassign`,
      { method: 'POST', body: { reason } },
    ),

  askSupport: (orderId: string, question: string, signal?: AbortSignal) =>
    apiRequest<SupportAskResponse>('/api/support/ask', {
      method: 'POST',
      body: { order_id: orderId, question },
      signal,
    }),

  spawnActors: (params: {
    riders: number;
    restaurants: number;
    customers: number;
    near: { lat: number; lng: number };
    rider_capacity: number;
  }) =>
    apiRequest<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>('/api/eval/actors', { method: 'POST', body: params }),

  demoPay: (orderId: string) =>
    apiRequest<{
      received: boolean;
      event_id: string;
      order_id: string;
      duplicate: boolean;
      payment_status: string;
      order_status?: string;
    }>('/api/admin/demo/pay', { method: 'POST', body: { order_id: orderId } }),

  getSimStatus: (signal?: AbortSignal) =>
    apiRequest<SimStatus>('/api/admin/demo/sim/status', { signal }),

  startSim: (params?: { riders?: number; orders?: number; restaurants?: number; capacity?: number }) =>
    apiRequest<{ started: boolean; running: boolean }>('/api/admin/demo/sim/start', {
      method: 'POST',
      body: params ?? { riders: 15, orders: 12, restaurants: 4, capacity: 2 },
    }),

  stopSim: () => apiRequest<{ stopping: boolean; running: boolean }>('/api/admin/demo/sim/stop', { method: 'POST' }),

  createIncident: (payload: {
    order_id: string;
    category: string;
    description: string;
    severity?: IncidentSeverity;
  }) => apiRequest<IncidentItem>('/api/incidents', { method: 'POST', body: payload }),

  listIncidents: (opts?: {
    state?: IncidentState;
    severity?: IncidentSeverity;
    category?: string;
    search?: string;
    limit?: number;
  }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (opts?.state) params.set('state', opts.state);
    if (opts?.severity) params.set('severity', opts.severity);
    if (opts?.category) params.set('category', opts.category);
    if (opts?.search) params.set('search', opts.search);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiRequest<{
      incidents: IncidentItem[];
      summary: { open: number; critical: number; needs_attention: number; resolved: number };
    }>(`/api/incidents${qs ? `?${qs}` : ''}`, { signal });
  },

  listOrderIncidents: (orderId: string, signal?: AbortSignal) =>
    apiRequest<{ incidents: IncidentItem[] }>(`/api/orders/${orderId}/incidents`, { signal }),

  getIncidentDetail: (incidentId: string, signal?: AbortSignal) =>
    apiRequest<IncidentDetailResponse>(`/api/incidents/${incidentId}`, { signal }),

  transitionIncident: (incidentId: string, state: IncidentState, note?: string) =>
    apiRequest<IncidentItem>(`/api/incidents/${incidentId}/transition`, {
      method: 'POST',
      body: note ? { state, note } : { state },
    }),

  addIncidentNote: (incidentId: string, message: string) =>
    apiRequest<{ id: number; incident_id: string; event_type: string; actor_role: string; message: string; created_at: string }>(
      `/api/incidents/${incidentId}/notes`,
      { method: 'POST', body: { message } },
    ),

  reassignFromIncident: (incidentId: string, reason?: string) =>
    apiRequest<{ incident_id: string; order_id: string; order_status: string; dispatch_status: string; order_version: number }>(
      `/api/incidents/${incidentId}/reassign`,
      { method: 'POST', body: reason ? { reason } : {} },
    ),

  analyzeIncidentAi: (incidentId: string, question?: string) =>
    apiRequest<IncidentAnalysisResponse>(`/api/admin/incidents/${incidentId}/analyze`, {
      method: 'POST',
      body: question ? { question } : {},
    }),

  listNotifications: (limit = 25, signal?: AbortSignal) =>
    apiRequest<{ items: NotificationItem[]; unread_count: number }>(
      `/api/notifications?limit=${limit}`,
      { signal },
    ),

  markNotificationRead: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: 'POST' }),

  markAllNotificationsRead: () =>
    apiRequest<{ ok: boolean; marked: number }>('/api/notifications/read-all', { method: 'POST' }),

  createNotificationTicket: () =>
    apiRequest<{ ticket: string; expires_in_seconds: number }>('/api/notifications/ticket', {
      method: 'POST',
    }),

  startDemoAdmin: () =>
    apiRequest<DemoAdminSessionResponse>('/api/auth/demo-admin', {
      method: 'POST',
      auth: false,
    }),

  getDemoAdminSnapshot: (signal?: AbortSignal) =>
    apiRequest<DemoAdminSnapshot>('/api/demo-admin/snapshot', { signal }),

  getDemoAdminOrders: (limit = 100, signal?: AbortSignal) =>
    apiRequest<{ read_only: boolean; orders: DemoAdminOrderItem[] }>(
      `/api/demo-admin/orders?limit=${limit}`,
      { signal },
    ),

  getDemoAdminRiders: (limit = 250, signal?: AbortSignal) =>
    apiRequest<{ read_only: boolean; riders: DemoAdminRiderItem[] }>(
      `/api/demo-admin/riders?limit=${limit}`,
      { signal },
    ),

  getDemoAdminHeatmap: (signal?: AbortSignal) =>
    apiRequest<DemandHeatmapResponse>('/api/demo-admin/demand/heatmap', { signal }),

  getDemoAdminIncidents: (limit = 50, signal?: AbortSignal) =>
    apiRequest<{
      read_only: boolean;
      summary: { open: number; critical: number; needs_attention: number; resolved: number };
      incidents: DemoAdminIncidentItem[];
    }>(`/api/demo-admin/incidents?limit=${limit}`, { signal }),
};
