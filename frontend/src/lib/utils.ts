import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { OrderStatus } from '@/types/api';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function shortId(id: string | null | undefined, len = 8): string {
  if (!id) return '—';
  return id.slice(0, len);
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds <= 0) return '0m';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatCoord(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return val.toFixed(4);
}

export function formatAge(iso: string | null | undefined): string {
  if (!iso) return '—';
  const diffSec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

export function formatCountdown(expiresAtIso: string, nowMs: number): number {
  const remaining = Math.ceil((new Date(expiresAtIso).getTime() - nowMs) / 1000);
  return Math.max(0, remaining);
}

export const ORDER_LIFECYCLE_STEPS: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
];

export function statusColorClasses(status: OrderStatus): {
  text: string;
  bg: string;
  dot: string;
  border: string;
} {
  switch (status) {
    case 'DELIVERED':
      return {
        text: 'text-emerald-400',
        bg: 'bg-emerald-500/10',
        dot: 'bg-emerald-400',
        border: 'border-emerald-500/25',
      };
    case 'PICKED_UP':
      return {
        text: 'text-blue-400',
        bg: 'bg-blue-500/10',
        dot: 'bg-blue-400',
        border: 'border-blue-500/25',
      };
    case 'READY':
      return {
        text: 'text-amber-400',
        bg: 'bg-amber-500/10',
        dot: 'bg-amber-400',
        border: 'border-amber-500/25',
      };
    case 'ACCEPTED':
      return {
        text: 'text-zinc-200',
        bg: 'bg-zinc-500/10',
        dot: 'bg-zinc-300',
        border: 'border-zinc-500/30',
      };
    case 'CANCELLED':
      return {
        text: 'text-red-400',
        bg: 'bg-red-500/10',
        dot: 'bg-red-400',
        border: 'border-red-500/25',
      };
    case 'PLACED':
    default:
      return {
        text: 'text-zinc-400',
        bg: 'bg-zinc-800/80',
        dot: 'bg-zinc-400',
        border: 'border-zinc-700',
      };
  }
}

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

export function estimateOrderEtaSeconds(
  status: OrderStatus,
  pickup: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
  riderLoc: { lat: number; lng: number; isOnline: boolean } | null,
): number | null {
  if (status === 'DELIVERED') return 0;
  if (status === 'CANCELLED' || status === 'PLACED' || status === 'ACCEPTED') return null;
  if (!riderLoc || !riderLoc.isOnline) return null;
  const roadFactor = 1.25;
  const speedKmh = 20;
  const kmPerSec = speedKmh / 3600;
  if (status === 'PICKED_UP') {
    return Math.max(30, Math.round((haversineKm(riderLoc.lat, riderLoc.lng, dropoff.lat, dropoff.lng) * roadFactor) / kmPerSec + 60));
  }
  const leg1 = haversineKm(riderLoc.lat, riderLoc.lng, pickup.lat, pickup.lng) * roadFactor;
  const leg2 = haversineKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng) * roadFactor;
  return Math.max(60, Math.round((leg1 + leg2) / kmPerSec + 240));
}
