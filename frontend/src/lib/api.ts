import { clearSession, getStoredToken } from '@/lib/auth';
import type {
  ActorOrder,
  AdminOrder,
  AdminRider,
  AdminRiderAnalyticsResponse,
  AuthTokenResponse,
  AuthUser,
  CustomerAddress,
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
  MarketplaceRestaurant,
  MenuItemRecord,
  NotificationItem,
  OpsSnapshot,
  OrderDispatchExplanation,
  OrderReceipt,
  OrderStatus,
  RecoveryEventItem,
  ReorderValidationResponse,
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

function handleAuthExpiredStatus(status: number, authEnabled = true): void {
  if (status === 401 && authEnabled) {
    clearSession();
    globalAuthExpiredHandler?.();
  }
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

  handleAuthExpiredStatus(res.status, opts.auth !== false);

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
    restaurant_address?: string;
    restaurant_city?: string;
    cuisines?: string[];
    service_radius_km?: number;
    lat?: number;
    lng?: number;
    rider_capacity?: number;
  }) =>
    apiRequest<AuthTokenResponse>('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: payload,
    }),

  discoverRestaurants: (
    opts?: {
      nearLat?: number;
      nearLng?: number;
      radiusKm?: number;
      q?: string;
      cuisine?: string;
      vegOnly?: boolean;
      maxPrice?: number;
      openOnly?: boolean;
      favouritesOnly?: boolean;
      serviceableOnly?: boolean;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (opts?.nearLat !== undefined) params.set('near_lat', String(opts.nearLat));
    if (opts?.nearLng !== undefined) params.set('near_lng', String(opts.nearLng));
    if (opts?.radiusKm !== undefined) params.set('radius_km', String(opts.radiusKm));
    if (opts?.q?.trim()) params.set('q', opts.q.trim());
    if (opts?.cuisine?.trim()) params.set('cuisine', opts.cuisine.trim());
    if (opts?.vegOnly) params.set('veg_only', 'true');
    if (opts?.maxPrice !== undefined) params.set('max_price', String(opts.maxPrice));
    if (opts?.openOnly) params.set('open_only', 'true');
    if (opts?.favouritesOnly) params.set('favourites_only', 'true');
    if (opts?.serviceableOnly === false) params.set('serviceable_only', 'false');
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiRequest<{ restaurants: MarketplaceRestaurant[] }>(
      `/api/marketplace/restaurants${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },

  getMarketplaceRestaurant: (
    restaurantId: string,
    near?: { lat: number; lng: number },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (near) {
      params.set('near_lat', String(near.lat));
      params.set('near_lng', String(near.lng));
    }
    const qs = params.toString();
    return apiRequest<{ restaurant: MarketplaceRestaurant; menu_items: MenuItemRecord[] }>(
      `/api/marketplace/restaurants/${restaurantId}${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },

  getOwnedRestaurantMenu: (restaurantId: string, signal?: AbortSignal) =>
    apiRequest<{ restaurant: MarketplaceRestaurant; menu_items: MenuItemRecord[] }>(
      `/api/restaurants/${restaurantId}/menu`,
      { signal },
    ),

  updateRestaurantSettings: (
    restaurantId: string,
    payload: {
      name?: string;
      description?: string | null;
      cuisines?: string[];
      address?: string | null;
      city?: string | null;
      lat?: number;
      lng?: number;
      is_open?: boolean;
      avg_prep_minutes?: number;
      delivery_fee?: number;
      service_radius_km?: number;
    },
  ) =>
    apiRequest<{ restaurant: MarketplaceRestaurant }>(`/api/restaurants/${restaurantId}/settings`, {
      method: 'PATCH',
      body: payload,
    }),

  createMenuItem: (
    restaurantId: string,
    payload: {
      name: string;
      description?: string;
      category: string;
      price: number;
      is_veg: boolean;
      is_available?: boolean;
      prep_minutes?: number;
      addons?: Array<{ name: string; price: number; is_veg?: boolean; is_available?: boolean }>;
    },
  ) =>
    apiRequest<{ item: MenuItemRecord }>(`/api/restaurants/${restaurantId}/menu`, {
      method: 'POST',
      body: payload,
    }),

  updateMenuItem: (
    restaurantId: string,
    itemId: string,
    payload: {
      name?: string;
      description?: string;
      category?: string;
      price?: number;
      is_veg?: boolean;
      is_available?: boolean;
      is_archived?: boolean;
      prep_minutes?: number;
    },
  ) =>
    apiRequest<{ item: MenuItemRecord }>(`/api/restaurants/${restaurantId}/menu/${itemId}`, {
      method: 'PATCH',
      body: payload,
    }),

  archiveMenuItem: (restaurantId: string, itemId: string) =>
    apiRequest<{ ok: boolean; id: string; archived: boolean }>(
      `/api/restaurants/${restaurantId}/menu/${itemId}`,
      { method: 'DELETE' },
    ),

  createRestaurantOrdersTicket: (restaurantId: string) =>
    apiRequest<{ ticket: string; expires_in_seconds: number }>(
      `/api/restaurants/${restaurantId}/orders/ticket`,
      { method: 'POST' },
    ),

  listAddresses: (signal?: AbortSignal) =>
    apiRequest<{ addresses: CustomerAddress[] }>('/api/customer/addresses', { signal }),

  createAddress: (payload: {
    label: 'HOME' | 'WORK' | 'OTHER';
    custom_label?: string;
    house_flat?: string;
    landmark?: string;
    formatted_address: string;
    lat: number;
    lng: number;
    is_default?: boolean;
  }) =>
    apiRequest<{ address: CustomerAddress }>('/api/customer/addresses', {
      method: 'POST',
      body: payload,
    }),

  deleteAddress: (id: string) =>
    apiRequest<{ ok: boolean; id: string }>(`/api/customer/addresses/${id}`, {
      method: 'DELETE',
    }),

  addFavourite: (restaurantId: string) =>
    apiRequest<{ ok: boolean; restaurant_id: string; is_favourite: boolean }>(
      `/api/customer/favourites/${restaurantId}`,
      { method: 'POST' },
    ),

  removeFavourite: (restaurantId: string) =>
    apiRequest<{ ok: boolean; restaurant_id: string; is_favourite: boolean }>(
      `/api/customer/favourites/${restaurantId}`,
      { method: 'DELETE' },
    ),

  getOrderReceipt: (orderId: string, signal?: AbortSignal) =>
    apiRequest<{ receipt: OrderReceipt }>(`/api/orders/${orderId}/receipt`, { signal }),

  submitOrderReview: (
    orderId: string,
    payload: { restaurant_rating: number; delivery_rating?: number; comment?: string },
  ) =>
    apiRequest<{
      review: { id: string; order_id: string; restaurant_rating: number; delivery_rating: number | null; comment: string | null; created_at: string };
    }>(`/api/orders/${orderId}/review`, { method: 'POST', body: payload }),

  reorderFromOrder: (orderId: string) =>
    apiRequest<ReorderValidationResponse>(`/api/orders/${orderId}/reorder`, { method: 'POST' }),

  createMarketplaceOrder: (
    idempotencyKey: string,
    payload: {
      restaurant_id: string;
      menu_items: Array<{
        menu_item_id: string;
        qty: number;
        addon_ids?: string[];
        cooking_instructions?: string;
      }>;
      address_id?: string;
      delivery?: { lat: number; lng: number; address?: string };
      delivery_instructions?: string;
      cooking_instructions?: string;
    },
  ) =>
    apiRequest<ActorOrder>('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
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
      items?: Array<{ name: string; qty: number; price: number }>;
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
    handleAuthExpiredStatus(res.status, true);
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

  getSupportConversation: (orderId: string, signal?: AbortSignal) =>
    apiRequest<{
      conversation_id: string | null;
      messages: Array<{
        id: string;
        role: 'user' | 'assistant' | 'system';
        content: string;
        evidence_id: string | null;
        metadata: Record<string, unknown>;
        created_at: string;
      }>;
      evidence: Array<{
        id: string;
        complaint_category: string;
        affected_item_name: string | null;
        mime_type: string;
        width: number;
        height: number;
        exif_stripped: boolean;
        ai_status: string;
        ai_analysis: {
          complaint_type: string;
          visible_findings: string[];
          evidence_assessment: string;
          requires_manual_review: boolean;
          safety_disclaimer: string;
        } | null;
        created_at: string;
      }>;
      refunds: {
        refunds: Array<{
          id: string;
          order_id: string;
          amount: number;
          payment_amount: number;
          refund_type: string;
          complaint_category: string;
          status: string;
          policy_decision: string;
          reason: string;
          review_note: string | null;
          is_simulated: boolean;
          escalated: boolean;
          created_at: string;
          updated_at: string;
        }>;
        completed_refunded: number;
        reserved_or_refunded: number;
        events: Array<{
          id: number;
          refund_id: string;
          from_status: string | null;
          to_status: string;
          actor_role: string;
          message: string;
          created_at: string;
        }>;
      };
    }>(`/api/support/conversations/${orderId}`, { signal }),

  sendSupportMessage: (orderId: string, message: string, complaintCategory?: string) =>
    apiRequest<{
      message: {
        id: string;
        role: 'assistant';
        content: string;
        metadata: Record<string, unknown>;
        created_at: string;
      };
      detected_complaint: string | null;
      requires_photo_hint: boolean;
      is_food_safety: boolean;
      support: SupportAskResponse;
    }>(`/api/support/conversations/${orderId}/messages`, {
      method: 'POST',
      body: { message, ...(complaintCategory ? { complaint_category: complaintCategory } : {}) },
    }),

  uploadSupportEvidence: async (params: {
    orderId: string;
    file: File;
    complaintCategory: string;
    affectedItemName?: string;
    note?: string;
  }) => {
    const form = new FormData();
    form.append('file', params.file);
    form.append('complaint_category', params.complaintCategory);
    if (params.affectedItemName) form.append('affected_item_name', params.affectedItemName);
    if (params.note) form.append('note', params.note);
    const token = getStoredToken();
    const res = await fetch(`${API_BASE_URL}/api/support/orders/${params.orderId}/evidence`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    });
    handleAuthExpiredStatus(res.status, true);
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const errObj = json?.error as { code?: string; message?: string } | undefined;
      throw new ApiError(res.status, errObj?.code ?? `HTTP_${res.status}`, errObj?.message ?? 'Upload failed');
    }
    return json as {
      evidence: {
        id: string;
        incident_id: string;
        complaint_category: string;
        affected_item_name: string | null;
        ai_status: string;
        ai_analysis: {
          complaint_type: string;
          visible_findings: string[];
          evidence_assessment: string;
          requires_manual_review: boolean;
          safety_disclaimer: string;
        } | null;
      };
    };
  },

  fetchPrivateEvidenceBlobUrl: async (evidenceId: string): Promise<string> => {
    const token = getStoredToken();
    const res = await fetch(`${API_BASE_URL}/api/support/evidence/${evidenceId}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    handleAuthExpiredStatus(res.status, true);
    if (!res.ok) throw new ApiError(res.status, `HTTP_${res.status}`, 'Could not load private evidence');
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },

  requestMockRefund: (
    orderId: string,
    idempotencyKey: string,
    payload: {
      complaint_category: string;
      requested_amount?: number;
      affected_item_name?: string;
      evidence_id?: string;
      reason?: string;
    },
  ) =>
    apiRequest<{
      refund: {
        id: string;
        amount: number;
        status: string;
        policy_decision: string;
        reason: string;
        is_simulated: boolean;
      };
      replayed: boolean;
    }>(`/api/refunds/orders/${orderId}`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: payload,
    }),

  appealRefund: (refundId: string, note: string) =>
    apiRequest<{ refund: { id: string; status: string } }>(`/api/refunds/${refundId}/appeal`, {
      method: 'POST',
      body: { note },
    }),

  listAdminRefunds: (status?: string) =>
    apiRequest<{
      refunds: Array<{
        id: string;
        order_id: string;
        evidence_id: string | null;
        amount: number;
        payment_amount: number;
        refund_type: string;
        complaint_category: string;
        status: string;
        policy_decision: string;
        reason: string;
        review_note: string | null;
        appeal_note: string | null;
        is_simulated: boolean;
        escalated: boolean;
        created_at: string;
      }>;
    }>(`/api/admin/refunds${status ? `?status=${encodeURIComponent(status)}` : ''}`),

  transitionAdminRefund: (refundId: string, status: string, reviewNote?: string) =>
    apiRequest<{ refund: { id: string; status: string } }>(`/api/admin/refunds/${refundId}/transition`, {
      method: 'POST',
      body: { status, ...(reviewNote ? { review_note: reviewNote } : {}) },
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
