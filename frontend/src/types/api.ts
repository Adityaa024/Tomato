export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus =
  | 'PENDING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'REFUND_PENDING'
  | 'REFUNDED';

export type DispatchStatus =
  | 'NOT_STARTED'
  | 'WAITING'
  | 'OFFERED'
  | 'ASSIGNED'
  | 'COMPLETED'
  | 'CANCELLED';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  id: string;
  role: UserRole;
  email: string | null;
  name: string;
  rider_id?: string;
  restaurant_ids?: string[];
}

export interface AuthTokenResponse {
  token: string;
  user: AuthUser;
}

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface DelayClassification {
  code: string;
  severity: 'none' | 'low' | 'medium' | 'high';
  evidence: string;
  elapsed_seconds: number | null;
  threshold_seconds: number | null;
}

export interface PendingOfferInfo {
  offer_id: string;
  rider_id: string;
  expires_at: string;
}

export interface AdminOrder {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_status: DispatchStatus;
  total: number;
  currency: string;
  restaurant_id: string;
  restaurant_name: string;
  zone_id: string;
  assigned_rider_id: string | null;
  pending_offer: PendingOfferInfo | null;
  batch_id: string | null;
  surge_multiplier: number;
  last_dispatch_reason: string | null;
  delay_reason: DelayClassification;
  pickup: GeoPoint;
  dropoff: GeoPoint;
  updated_at: string;
}

export interface AdminRider {
  id: string;
  capacity: number;
  active_count: number;
  reserved_count: number;
  free_slots: number;
  is_online: boolean;
  last_ping_age_seconds: number | null;
  location: GeoPoint | null;
}

export interface LiveMetricsSnapshot {
  ordersByStatus: Record<string, number>;
  waitingReadyOrders: number;
  pendingOffers: number;
  activeAssignments: number;
  activeBatches: number;
  offersExpiredTotal: number;
  offersDeclinedTotal: number;
  ridersTotal: number;
  ridersOnline: number;
  ridersOffline: number;
  reservedCapacityTotal: number;
  activeCapacityTotal: number;
  dispatchLatencyMs: { p50: number; p95: number; p99: number; samples: number };
  sseActiveClients: number;
  dependencies: { postgres: boolean; valkey: boolean; worker: boolean };
  invariants: {
    doubleAssignments: number;
    capacityViolations: number;
    duplicatePendingOffers: number;
    reservedCounterDrifts: number;
    activeCounterDrifts: number;
  };
}

export interface SurgeZone {
  zone_id: string;
  waiting_orders: number;
  online_riders: number;
  free_capacity_slots: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
  computed_at: string;
}

export interface RouteStop {
  type: 'PICKUP' | 'DROPOFF' | string;
  order_id: string;
  lat: number;
  lng: number;
}

export interface ActiveBatch {
  id: string;
  rider_id: string;
  state: string;
  detour_ratio: number;
  route_stops: RouteStop[];
  created_at: string;
}

export interface RestaurantInfo {
  id: string;
  name: string;
  lat: number;
  lng: number;
  zone_id: string;
}

export interface OpsSnapshot {
  metrics: LiveMetricsSnapshot;
  surge_zones: SurgeZone[];
  restaurants?: RestaurantInfo[];
  active_batches: ActiveBatch[];
  generated_at: string;
}

export interface TrackingEta {
  eta_seconds: number | null;
  eta_status: string;
  distance_km: number | null;
  method: string | null;
  road_factor: number | null;
  speed_kmh: number | null;
  disclaimer?: string;
}

export interface TrackingRiderLocation {
  rider_id: string;
  lat: number;
  lng: number;
  is_online: boolean;
  is_stale: boolean;
  age_seconds: number | null;
  updated_at: string | null;
  source: 'valkey_live' | 'postgres_fallback';
}

export interface TrackingSnapshot {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_status: DispatchStatus;
  version: number;
  assigned_rider_id: string | null;
  batch_id: string | null;
  route_stops: RouteStop[] | null;
  restaurant: {
    id: string;
    name: string;
    lat: number;
    lng: number;
  };
  dropoff: {
    lat: number;
    lng: number;
    address: string | null;
  };
  rider_location: TrackingRiderLocation | null;
  eta: TrackingEta;
  snapshot_at: string;
}

export interface SupportToolCall {
  name: string;
  ok: boolean;
  summary: Record<string, unknown>;
}

export interface SupportAskResponse {
  answer: string;
  order_id: string;
  order_status: string;
  payment_status: string;
  dispatch_status: string;
  assigned_rider_id: string | null;
  eta_seconds: number | null;
  eta_status: string;
  delay_reason: DelayClassification;
  facts: Record<string, unknown>;
  tool_calls: SupportToolCall[];
  provider: string;
  grounded: boolean;
  grounding_override: boolean;
  fallback_reason?: string;
}

export interface SimStatus {
  running: boolean;
  started_at: string | null;
  stopped_at: string | null;
  config: {
    riders: number;
    orders: number;
    restaurants: number;
    capacity: number;
    deliverySimSec: number;
  } | null;
  stats: {
    ordersCreated: number;
    ordersPaid: number;
    ordersDelivered: number;
    locationPings: number;
    errors: number;
  };
}

export interface ActorOrder {
  id: string;
  status: OrderStatus;
  total: number;
  total_minor: string;
  currency: string;
  payment_status: PaymentStatus;
  dispatch_status: DispatchStatus;
  customer_id: string;
  restaurant_id: string;
  restaurant_name: string;
  zone_id: string;
  assigned_rider_id: string | null;
  batch_id: string | null;
  pickup: GeoPoint;
  delivery: {
    lat: number;
    lng: number;
    address: string | null;
  };
  note?: string | null;
  version: number;
  dispatch_round: number;
  dispatch_attempt: number;
  last_dispatch_reason: string | null;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  updated_at: string;
}

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
  expires_at?: string;
  distance_km?: number;
  round?: number;
  attempt?: number;
  restaurant_name?: string;
  pickup?: GeoPoint;
  dropoff?: {
    lat: number;
    lng: number;
    address: string | null;
  };
  delivery_distance_km?: number;
  estimated_duration_seconds?: number;
  is_batched?: boolean;
  order_total?: number;
  currency?: string;
  note?: string | null;
}

export interface RiderSummary {
  id: string;
  capacity: number;
  active_count: number;
  reserved_count: number;
  free_slots: number;
  is_online: boolean;
  accepting_offers?: boolean;
  last_ping_age_seconds: number | null;
  accuracy_m?: number | null;
  speed_mps?: number | null;
  stationary_seconds?: number | null;
  last_seen_at?: string | null;
  completed_deliveries_count?: number;
  location: GeoPoint | null;
  active_batch: {
    id: string;
    detour_ratio: number;
    route_stops: RouteStop[];
  } | null;
}

export interface RiderHistoryItem {
  id: string;
  status: OrderStatus;
  restaurant_name: string;
  total: number;
  currency: string;
  batch_id: string | null;
  is_batched: boolean;
  distance_km: number;
  delivery_address: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  duration_seconds: number | null;
}

export interface RiderHistoryResponse {
  items: RiderHistoryItem[];
  stats: {
    completed_count: number;
    batched_count: number;
    cancelled_count: number;
    avg_delivery_seconds: number | null;
  };
}

export type StreamConnectionState = 'connecting' | 'live' | 'reconnecting' | 'disconnected';
