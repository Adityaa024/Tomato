import type { DispatchStatus, OrderStatus, PaymentStatus } from '@/types/api';

export const STATUS_LABEL: Record<OrderStatus, string> = {
  PLACED: 'Order Placed',
  ACCEPTED: 'Preparing',
  READY: 'Ready for Pickup',
  PICKED_UP: 'On the Way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export const PAYMENT_LABEL: Record<PaymentStatus, string> = {
  PENDING: 'Payment Pending',
  SUCCEEDED: 'Paid',
  FAILED: 'Payment Failed',
  REFUND_PENDING: 'Refund Pending',
  REFUNDED: 'Refunded',
};

export const DISPATCH_LABEL: Record<DispatchStatus, string> = {
  NOT_STARTED: 'Waiting for Kitchen',
  WAITING: 'Finding a Delivery Partner',
  OFFERED: 'Contacting Nearby Partner',
  ASSIGNED: 'Partner Assigned',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

export const DELAY_LABEL: Record<string, string> = {
  ON_TIME: 'On schedule',
  PAYMENT_PENDING: 'Waiting for payment confirmation',
  RESTAURANT_DELAY: 'Taking longer at the kitchen',
  NO_AVAILABLE_RIDER: 'All nearby partners are busy',
  RIDER_ACCEPTANCE_TIMEOUT: 'Reassigning to next partner',
  RIDER_OFFLINE: 'Partner signal paused',
  DELIVERY_DELAY: 'Running behind schedule',
  ORDER_CANCELLED: 'Order cancelled',
  UNKNOWN: 'Checking status',
};

export function friendlyStatus(status: OrderStatus): string {
  return STATUS_LABEL[status] ?? status;
}

export function friendlyPayment(status: PaymentStatus): string {
  return PAYMENT_LABEL[status] ?? status;
}

export function friendlyDispatch(status: DispatchStatus): string {
  return DISPATCH_LABEL[status] ?? status;
}

export function friendlyDelay(code: string): string {
  return DELAY_LABEL[code] ?? 'Update available';
}

export function friendlyOrderRef(id: string): string {
  return `Order #${id.slice(0, 6).toUpperCase()}`;
}

export function friendlyPartnerRef(id: string | null | undefined): string {
  if (!id) return 'Not assigned yet';
  return `Partner #${id.slice(0, 5).toUpperCase()}`;
}

export function friendlyCurrency(amount: number, currency = 'INR'): string {
  if (currency === 'INR') return `₹${amount.toFixed(amount % 1 === 0 ? 0 : 2)}`;
  return `${currency} ${amount.toFixed(2)}`;
}

export function friendlyEtaText(seconds: number | null | undefined, status?: OrderStatus): string {
  if (status === 'DELIVERED') return 'Delivered';
  if (status === 'CANCELLED') return 'Cancelled';
  if (seconds === null || seconds === undefined) return 'Estimating…';
  if (seconds <= 60) return 'Arriving soon';
  const mins = Math.round(seconds / 60);
  return `${mins} min`;
}

export function friendlyDisplayName(name: string | null | undefined): string {
  if (!name) return '';
  const kMatch = /^Eval Kitchen [0-9a-f]+-(\d+)$/i.exec(name.trim());
  if (kMatch) return `Tomato Kitchen #${kMatch[1]}`;
  const cMatch = /^Eval Customer [0-9a-f]+-(\d+)$/i.exec(name.trim());
  if (cMatch) return `Demo Customer #${cMatch[1]}`;
  const roMatch = /^Eval Restaurant Owner [0-9a-f]+-(\d+)$/i.exec(name.trim());
  if (roMatch) return `Kitchen Manager #${roMatch[1]}`;
  const rMatch = /^Eval Rider [0-9a-f]+-(\d+)$/i.exec(name.trim());
  if (rMatch) return `Delivery Partner #${rMatch[1]}`;
  return name;
}

export function friendlyErrorMessage(code: string, fallback: string): string {
  switch (code) {
    case 'PAYMENT_REQUIRED':
    case 'ORDER_NOT_PAID':
      return 'Please confirm payment before the kitchen accepts this order.';
    case 'INVALID_TRANSITION':
      return 'This action is no longer available for the order’s current step.';
    case 'OFFER_EXPIRED':
      return 'This delivery request timed out and was offered to the next partner.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Too many requests in a short time. Please wait a moment and try again.';
    case 'INVALID_CREDENTIALS':
      return 'Incorrect email or password. Please check and try again.';
    case 'EMAIL_ALREADY_EXISTS':
      return 'An account with this email already exists. Try signing in instead.';
    case 'FORBIDDEN_ORDER_ACCESS':
    case 'FORBIDDEN_RIDER_ACCESS':
      return 'You don’t have permission to access this item.';
    case 'DELIVERY_OUT_OF_RANGE':
      return 'That delivery address is too far from the restaurant. Please pick a nearby location within the city.';
    case 'LOCATION_STORE_UNAVAILABLE':
      return 'Live location updates are temporarily unavailable. Please retry.';
    default:
      return fallback;
  }
}

export function statusBadgeVariant(status: OrderStatus): 'emerald' | 'amber' | 'blue' | 'red' | 'neutral' {
  switch (status) {
    case 'DELIVERED':
      return 'emerald';
    case 'PICKED_UP':
      return 'blue';
    case 'READY':
      return 'amber';
    case 'ACCEPTED':
      return 'blue';
    case 'CANCELLED':
      return 'red';
    default:
      return 'neutral';
  }
}

export interface PresetDropAddress {
  id: string;
  label: string;
  detail: string;
  lat: number;
  lng: number;
}

export const PRESET_ADDRESSES: PresetDropAddress[] = [
  { id: 'cp', label: 'Connaught Place, Block B', detail: 'Central Delhi · ~1.2 km', lat: 28.6315, lng: 77.2167 },
  { id: 'kg', label: 'Khan Market, Lane 4', detail: 'South Central · ~1.8 km', lat: 28.6001, lng: 77.227 },
  { id: 'mp', label: 'Mandi House Metro Gate 2', detail: 'Central Delhi · ~1.4 km', lat: 28.6256, lng: 77.2341 },
  { id: 'ig', label: 'India Gate Lawns, North', detail: 'Central Delhi · ~2.1 km', lat: 28.6129, lng: 77.2295 },
];

export const PRESET_ORDER_AMOUNTS = [
  { label: '₹249', subtitle: 'Light meal', value: 249 },
  { label: '₹499', subtitle: 'Standard order', value: 499 },
  { label: '₹799', subtitle: 'Family combo', value: 799 },
];

export function friendlyRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const sec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 10) return 'Just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

export function getMapStyleUrl(dark: boolean): string {
  return dark
    ? 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'
    : 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
}
