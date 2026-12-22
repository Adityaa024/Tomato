import { clearSession, getStoredToken } from '@/lib/auth';
import type {
  AdminOrder,
  AdminRider,
  AuthTokenResponse,
  AuthUser,
  OpsSnapshot,
  SimStatus,
  SupportAskResponse,
} from '@/types/api';

export const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL || 'https://tomato-live-ic3o.onrender.com'
).replace(/\/$/, '');

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  signal?: AbortSignal;
}

async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (opts.auth !== false) {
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
    const errObj = json?.error as { code?: string; message?: string } | undefined;
    const retryHeader = res.headers.get('retry-after');
    const retryAfterSec = retryHeader ? Number(retryHeader) : undefined;
    throw new ApiError(
      res.status,
      errObj?.code ?? `HTTP_${res.status}`,
      errObj?.message ?? res.statusText ?? 'Request failed',
      Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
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

  me: () => apiRequest<AuthUser>('/api/auth/me'),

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
};
