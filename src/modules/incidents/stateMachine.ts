import type { IncidentSeverity, IncidentState, UserRole } from '../../db/schema.js';

export const CUSTOMER_INCIDENT_CATEGORIES = [
  'ORDER_DELAYED',
  'RIDER_NOT_MOVING',
  'RIDER_UNREACHABLE',
  'STATUS_CONCERN',
  'OTHER_DELIVERY_ISSUE',
  // Extended Phase E multimodal food-quality & refund categories
  'SPOILED_FOOD',
  'FOREIGN_OBJECT',
  'WRONG_ITEM',
  'MISSING_ITEM',
  'FOOD_SPILLAGE',
  'DAMAGED_PACKAGING',
  'COLD_FOOD',
  'VEG_NONVEG_MISMATCH',
  'ALLERGY_CONCERN',
  'ORDER_NOT_DELIVERED',
  'DELIVERY_DELAY',
  'PAYMENT_FAILURE',
  'DUPLICATE_PAYMENT',
  'REFUND_NOT_RECEIVED',
  'RESTAURANT_CANCELLATION',
  'INCORRECT_DELIVERY_ADDRESS',
  'OTHER',
] as const;

export const RESTAURANT_INCIDENT_CATEGORIES = [
  'PREP_DELAYED',
  'ORDER_UNAVAILABLE',
  'RIDER_NOT_ARRIVED',
  'PICKUP_PROBLEM',
] as const;

export const RIDER_INCIDENT_CATEGORIES = [
  'RESTAURANT_DELAY',
  'CUSTOMER_UNREACHABLE',
  'INCORRECT_ADDRESS',
  'VEHICLE_BREAKDOWN',
  'CONNECTIVITY_PROBLEM',
  'ASSISTANCE_REQUIRED',
] as const;

export const SYSTEM_INCIDENT_CATEGORIES = [
  'READY_WAIT_TOO_LONG',
  'NO_ELIGIBLE_RIDER',
  'REPEATED_OFFER_EXPIRATIONS',
  'RIDER_OFFLINE_ASSIGNED',
  'RIDER_STATIONARY',
  'EXCESSIVE_PREP_TIME',
  'DELIVERY_ETA_EXCEEDED',
] as const;

export const ALL_INCIDENT_CATEGORIES = [
  ...CUSTOMER_INCIDENT_CATEGORIES,
  ...RESTAURANT_INCIDENT_CATEGORIES,
  ...RIDER_INCIDENT_CATEGORIES,
  ...SYSTEM_INCIDENT_CATEGORIES,
] as const;

export type IncidentCategory = (typeof ALL_INCIDENT_CATEGORIES)[number];

const ROLE_CATEGORY_MAP: Record<UserRole, Set<string>> = {
  customer: new Set<string>(CUSTOMER_INCIDENT_CATEGORIES),
  restaurant: new Set<string>(RESTAURANT_INCIDENT_CATEGORIES),
  rider: new Set<string>(RIDER_INCIDENT_CATEGORIES),
  admin: new Set<string>(ALL_INCIDENT_CATEGORIES),
};

export function isCategoryAllowedForRole(role: UserRole, category: string): boolean {
  return ROLE_CATEGORY_MAP[role]?.has(category) ?? false;
}

export function defaultSeverityForCategory(category: string, orderStatus?: string): IncidentSeverity {
  if (
    category === 'VEHICLE_BREAKDOWN' ||
    category === 'ASSISTANCE_REQUIRED' ||
    category === 'FOREIGN_OBJECT' ||
    category === 'ALLERGY_CONCERN' ||
    category === 'VEG_NONVEG_MISMATCH' ||
    category === 'SPOILED_FOOD'
  ) {
    return 'CRITICAL';
  }
  if (category === 'RIDER_OFFLINE_ASSIGNED') {
    return orderStatus === 'PICKED_UP' ? 'CRITICAL' : 'HIGH';
  }
  if (
    category === 'NO_ELIGIBLE_RIDER' ||
    category === 'ORDER_UNAVAILABLE' ||
    category === 'REPEATED_OFFER_EXPIRATIONS' ||
    category === 'WRONG_ITEM' ||
    category === 'MISSING_ITEM' ||
    category === 'ORDER_NOT_DELIVERED' ||
    category === 'DUPLICATE_PAYMENT'
  ) {
    return 'HIGH';
  }
  if (
    category === 'RIDER_NOT_MOVING' ||
    category === 'RIDER_STATIONARY' ||
    category === 'EXCESSIVE_PREP_TIME' ||
    category === 'DELIVERY_ETA_EXCEEDED' ||
    category === 'READY_WAIT_TOO_LONG' ||
    category === 'CUSTOMER_UNREACHABLE' ||
    category === 'INCORRECT_ADDRESS'
  ) {
    return 'MEDIUM';
  }
  return 'MEDIUM';
}

const LEGAL_TRANSITIONS: Record<IncidentState, ReadonlySet<IncidentState>> = {
  OPEN: new Set<IncidentState>(['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']),
  ACKNOWLEDGED: new Set<IncidentState>(['IN_PROGRESS', 'RESOLVED', 'CLOSED']),
  IN_PROGRESS: new Set<IncidentState>(['RESOLVED', 'CLOSED']),
  RESOLVED: new Set<IncidentState>(['IN_PROGRESS', 'CLOSED']),
  CLOSED: new Set<IncidentState>([]),
};

export function canTransitionIncident(from: IncidentState, to: IncidentState): boolean {
  return LEGAL_TRANSITIONS[from]?.has(to) ?? false;
}

export const OPEN_INCIDENT_STATES: IncidentState[] = ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'];
