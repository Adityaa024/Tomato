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

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin' | 'demo_admin';

export interface AuthUser {
  id: string;
  role: UserRole;
  email: string | null;
  name: string;
  read_only?: boolean;
  rider_id?: string;
  restaurant_ids?: string[];
}

export interface DemoAdminSessionResponse {
  token: string;
  expires_in_seconds: number;
  read_only: boolean;
  user: AuthUser;
}

export interface DemoAdminSnapshot {
  read_only: boolean;
  metrics: {
    ordersByStatus: Record<string, number>;
    waitingReadyOrders: number;
    pendingOffers: number;
    activeAssignments: number;
    activeBatches: number;
    ridersTotal: number;
    ridersOnline: number;
    ridersOffline: number;
    invariants: {
      doubleAssignments: number;
      capacityViolations: number;
      duplicatePendingOffers: number;
      reservedCounterDrifts: number;
      activeCounterDrifts: number;
    };
  };
  surge_zones: Array<{
    zone_id: string;
    waiting_orders: number;
    online_riders: number;
    free_capacity_slots: number;
    demand_supply_ratio: number;
    surge_multiplier: number;
    computed_at: string;
  }>;
  active_batches: Array<{
    id: string;
    partner_ref: string;
    state: string;
    detour_ratio: number;
    stop_count: number;
    created_at: string;
  }>;
  restaurants: Array<{
    id: string;
    name: string;
    lat: number;
    lng: number;
    zone_id: string;
  }>;
  timestamp: string;
}

export interface DemoAdminOrderItem {
  id: string;
  order_ref: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  dispatch_status: DispatchStatus;
  total: number;
  currency: string;
  restaurant_name: string;
  restaurant_coords: GeoPoint;
  approx_dropoff: GeoPoint;
  partner_ref: string | null;
  batch_id: string | null;
  surge_multiplier: number;
  last_dispatch_reason: string | null;
  placed_at: string;
  updated_at: string;
}

export interface DemoAdminRiderItem {
  id: string;
  partner_ref: string;
  capacity: number;
  active_count: number;
  reserved_count: number;
  accepting_offers: boolean;
  is_online: boolean;
  gps_status: string;
  age_seconds: number | null;
  lat: number | null;
  lng: number | null;
}

export interface DemoAdminIncidentItem {
  id: string;
  order_ref: string;
  category: string;
  severity: string;
  state: string;
  source: string;
  observation_type: string;
  created_at: string;
  updated_at: string;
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

export type GpsStatus = 'ONLINE' | 'STALE' | 'OFFLINE';
export type GpsQuality = 'HIGH' | 'GOOD' | 'POOR' | 'UNKNOWN';
export type DemandSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface AdminRider {
  id: string;
  capacity: number;
  active_count: number;
  reserved_count: number;
  free_slots: number;
  is_online: boolean;
  gps_status?: GpsStatus;
  gps_quality?: GpsQuality;
  accuracy_m?: number | null;
  accepting_offers?: boolean;
  last_ping_age_seconds: number | null;
  location: GeoPoint | null;
}

export interface DemandZoneSnapshot {
  zone_id: string;
  area_label: string;
  center: GeoPoint;
  radius_km: number;
  waiting_orders: number;
  recent_orders: number;
  ready_orders: number;
  active_deliveries: number;
  online_riders: number;
  available_capacity: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
  severity: DemandSeverity;
  computed_at: string;
  freshness_seconds: number;
  is_stale: boolean;
}

export interface DemandHeatmapResponse {
  enabled: boolean;
  window_minutes: number;
  zones: DemandZoneSnapshot[];
  summary: {
    total_zones: number;
    critical_zones: number;
    high_zones: number;
    total_waiting_orders: number;
    total_active_deliveries: number;
    total_online_riders: number;
    total_available_capacity: number;
  };
  generated_at: string;
  cache_ttl_seconds: number;
  cached: boolean;
}

export interface RiderHotspotItem {
  zone_id: string;
  area_label: string;
  center: GeoPoint;
  approx_distance_km: number;
  demand_level: DemandSeverity;
  surge_multiplier: number;
  explanation: string;
  updated_at: string;
}

export interface RiderHotspotsResponse {
  advisory_only: true;
  location_available: boolean;
  rider_location: GeoPoint | null;
  hotspots: RiderHotspotItem[];
  generated_at: string;
}

export interface RecoveryEventItem {
  id: number;
  order_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_role: string | null;
  order_version: number;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface OrderDispatchExplanation {
  order_id: string;
  status: string;
  dispatch_status: string;
  surge_multiplier: number;
  dispatch_round: number;
  dispatch_attempt: number;
  last_dispatch_reason: string | null;
  summary: string;
  assigned_rider_gps: {
    rider_id: string;
    gps_status: string;
    gps_quality: string;
    accuracy_m: number | null;
    last_ping_age_seconds: number | null;
  } | null;
  offers: Array<{
    offer_id: string;
    rider_id: string;
    state: string;
    round: number;
    attempt: number;
    distance_km: number;
    reason: string | null;
    offered_at: string;
    expires_at: string;
    responded_at: string | null;
  }>;
  timeline: Array<{
    id: number;
    event_type: string;
    actor_role: string | null;
    from_status: string | null;
    to_status: string | null;
    metadata: Record<string, unknown>;
    created_at: string;
  }>;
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
  gps_status?: GpsStatus;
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

export interface OrderItemAddonSnapshot {
  id: string;
  name: string;
  price_minor: string;
  price: number;
}

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
  menu_item_id?: string;
  price_minor?: string;
  line_total_minor?: string;
  is_veg?: boolean;
  addons?: OrderItemAddonSnapshot[];
  cooking_instructions?: string | null;
}

export interface ActorOrder {
  id: string;
  status: OrderStatus;
  total: number;
  total_minor: string;
  subtotal?: number | null;
  subtotal_minor?: string | null;
  delivery_fee?: number;
  delivery_fee_minor?: string;
  is_marketplace_order?: boolean;
  currency: string;
  payment_status: PaymentStatus;
  dispatch_status: DispatchStatus;
  customer_id: string;
  restaurant_id: string;
  restaurant_name: string;
  zone_id: string;
  assigned_rider_id: string | null;
  batch_id: string | null;
  items?: OrderItem[];
  pickup: GeoPoint;
  delivery: {
    lat: number;
    lng: number;
    address: string | null;
  };
  delivery_instructions?: string | null;
  cooking_instructions?: string | null;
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
  gps_status?: GpsStatus;
  gps_quality?: GpsQuality;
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

export type DatePreset = 'today' | '7d' | '30d' | 'custom';

export interface RiderPerformanceResponse {
  rider_id: string;
  range: {
    preset: DatePreset;
    from: string;
    to: string;
    timezone: string;
    start_utc: string;
    end_utc_exclusive: string;
  };
  metrics: {
    completed_deliveries: number;
    accepted_offers: number;
    declined_offers: number;
    expired_offers: number;
    acceptance_rate_pct: number | null;
    avg_pickup_seconds: number | null;
    avg_delivery_seconds: number | null;
    batched_deliveries: number;
    batch_utilization_pct: number | null;
    online_duration_seconds: number;
    order_cancelled_count: number;
    reassigned_count: number;
  };
  definitions: {
    online_duration: string;
    acceptance_rate: string;
    avg_pickup_duration: string;
    avg_delivery_duration: string;
  };
  daily: Array<{
    date: string;
    completed_deliveries: number;
    online_seconds: number;
    accepted_offers: number;
    declined_offers: number;
    expired_offers: number;
    avg_delivery_seconds: number | null;
  }>;
  generated_at: string;
}

export interface AdminRiderAnalyticsItem {
  rider_id: string;
  name: string;
  is_online: boolean;
  gps_status: GpsStatus;
  capacity: number;
  active_count: number;
  reserved_count: number;
  completed_deliveries: number;
  batched_deliveries: number;
  batch_utilization_pct: number | null;
  avg_delivery_seconds: number | null;
  online_duration_seconds: number;
  accepted_offers: number;
  declined_offers: number;
  expired_offers: number;
  acceptance_rate_pct: number | null;
  order_cancelled_count: number;
  reassigned_count: number;
}

export interface AdminRiderAnalyticsResponse {
  range: { from: string; to: string; timezone: string; preset: DatePreset };
  disclaimer: string;
  items: AdminRiderAnalyticsItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    total_pages: number;
    has_more: boolean;
  };
}

export interface RiderHistoryItem {
  id: string;
  assignment_id?: string;
  assignment_state?: string;
  reassigned?: boolean;
  status: OrderStatus;
  restaurant_name: string;
  total: number;
  currency: string;
  batch_id: string | null;
  is_batched: boolean;
  distance_km: number;
  delivery_address: string | null;
  assigned_at?: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  ended_at?: string | null;
  duration_seconds: number | null;
}

export interface RiderHistoryResponse {
  items: RiderHistoryItem[];
  pagination?: {
    page: number;
    limit: number;
    total: number;
    total_pages: number;
    has_more: boolean;
  };
  range?: { from: string; to: string; timezone: string; preset: DatePreset } | null;
  stats: {
    completed_count: number;
    batched_count: number;
    cancelled_count: number;
    reassigned_count?: number;
    avg_delivery_seconds: number | null;
  };
}

export type IncidentState = 'OPEN' | 'ACKNOWLEDGED' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';
export type IncidentSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface IncidentItem {
  id: string;
  order_id: string;
  reporter_user_id: string | null;
  reporter_role: string;
  category: string;
  description: string;
  severity: IncidentSeverity;
  state: IncidentState;
  source: string;
  observation_type: string;
  suspected_cause: string | null;
  resolution_note: string | null;
  resolved_by_user_id: string | null;
  resolved_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface IncidentDetailResponse {
  incident: IncidentItem;
  audit_timeline: Array<{
    id: number;
    event_type: string;
    from_state: string | null;
    to_state: string | null;
    actor_role: string;
    message: string;
    metadata: Record<string, unknown>;
    created_at: string;
  }>;
  order: {
    id: string;
    status: OrderStatus;
    payment_status: PaymentStatus;
    dispatch_status: DispatchStatus;
    assigned_rider_id: string | null;
    batch_id: string | null;
    placed_at: string;
    accepted_at: string | null;
    ready_at: string | null;
    picked_up_at: string | null;
    delivered_at: string | null;
    cancelled_at: string | null;
  } | null;
  rider_telemetry?: {
    rider_id: string;
    gps_status: string;
    gps_quality: string;
    accuracy_m: number | null;
    last_ping_age_seconds: number | null;
    stationary_seconds: number | null;
  } | null;
  dispatch_events?: Array<{
    id: number;
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_role: string | null;
    metadata: Record<string, unknown>;
    created_at: string;
  }>;
}

export interface IncidentAnalysisResponse extends SupportAskResponse {
  incident_id: string;
  classified_issue: string;
  observation_type: string;
  suspected_cause: string | null;
  uncertain_info: string;
  suggested_next_action: string;
}

export interface NotificationItem {
  id: string;
  order_id: string | null;
  incident_id: string | null;
  type: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  read_at: string | null;
  created_at: string;
}

export type StreamConnectionState = 'connecting' | 'live' | 'reconnecting' | 'disconnected';

export interface MenuAddonItem {
  id: string;
  name: string;
  price: number;
  price_minor: string;
  is_veg: boolean;
  is_available: boolean;
}

export interface MenuItemRecord {
  id: string;
  restaurant_id: string;
  name: string;
  description: string;
  category: string;
  price: number;
  price_minor: string;
  image_url: string | null;
  is_veg: boolean;
  is_available: boolean;
  is_archived: boolean;
  prep_minutes: number;
  addons: MenuAddonItem[];
  sort_order: number;
}

export interface MarketplaceRestaurant {
  id: string;
  name: string;
  description: string | null;
  cuisines: string[];
  address: string | null;
  city: string | null;
  lat: number;
  lng: number;
  zone_id: string;
  is_open: boolean;
  is_demo: boolean;
  image_url: string | null;
  avg_prep_minutes: number;
  delivery_fee: number;
  delivery_fee_minor: string;
  service_radius_km: number;
  distance_km: number | null;
  is_serviceable: boolean;
  is_favourite: boolean;
  menu_item_count?: number;
  starting_price?: number | null;
  avg_rating: number | null;
  review_count: number;
  matching_dishes?: Array<{ id: string; name: string; price: number; is_veg: boolean }>;
}

export interface CustomerAddress {
  id: string;
  label: 'HOME' | 'WORK' | 'OTHER';
  custom_label: string | null;
  house_flat: string | null;
  landmark: string | null;
  formatted_address: string;
  lat: number;
  lng: number;
  is_default: boolean;
}

export interface OrderReceipt {
  receipt_number: string;
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  currency: string;
  restaurant: { id: string; name: string; address: string | null };
  items: OrderItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  delivery_address: string | null;
  delivery_instructions: string | null;
  cooking_instructions: string | null;
  placed_at: string;
  delivered_at: string | null;
  is_simulated_payment: boolean;
  review: {
    restaurant_rating: number;
    delivery_rating: number | null;
    comment: string | null;
    created_at: string;
  } | null;
}

export interface ReorderValidationResponse {
  restaurant: {
    id: string;
    name: string;
    is_open: boolean;
    delivery_fee: number;
    service_radius_km: number;
  };
  available_items: Array<{
    menu_item_id: string;
    name: string;
    qty: number;
    current_price: number;
    previous_price: number;
    price_changed: boolean;
    is_veg: boolean;
    cooking_instructions: string | null;
  }>;
  unavailable_items: Array<{ name: string; reason: string }>;
}

export interface CartEntry {
  key: string;
  menuItem: MenuItemRecord;
  qty: number;
  selectedAddonIds: string[];
  cookingInstructions: string;
}
