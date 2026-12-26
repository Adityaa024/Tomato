import { useEffect, useState } from 'react';
import { connectAuthenticatedSse } from '@/lib/sse';
import type { StreamConnectionState, TrackingSnapshot } from '@/types/api';

export interface TrackingStreamState {
  connectionState: StreamConnectionState;
  snapshot: TrackingSnapshot | null;
  lastEventAt: string | null;
  events: Array<{ id: string; type: string; summary: string; at: string }>;
}

/**
 * Opens an individual authenticated SSE stream ONLY for the currently selected order.
 * Disposes immediately when selection changes or component unmounts.
 */
export function useOrderTracking(
  orderId: string | null,
  enabled: boolean,
  onAuthExpired: () => void,
): TrackingStreamState {
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('disconnected');
  const [snapshot, setSnapshot] = useState<TrackingSnapshot | null>(null);
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);
  const [events, setEvents] = useState<TrackingStreamState['events']>([]);

  useEffect(() => {
    if (!orderId || !enabled) {
      setConnectionState('disconnected');
      setSnapshot(null);
      setEvents([]);
      setLastEventAt(null);
      return;
    }

    setSnapshot(null);
    setEvents([]);
    const ctrl = new AbortController();

    const pushLog = (type: string, summary: string) => {
      const at = new Date().toISOString();
      setLastEventAt(at);
      setEvents((prev) =>
        [{ id: `${type}-${Date.now()}-${Math.random()}`, type, summary, at }, ...prev].slice(0, 25),
      );
    };

    void connectAuthenticatedSse({
      path: `/api/orders/${orderId}/track`,
      signal: ctrl.signal,
      onStateChange: setConnectionState,
      onAuthExpired,
      onEvent: (frame) => {
        try {
          const data = JSON.parse(frame.data) as Record<string, unknown>;
          if (typeof data.order_id === 'string' && data.order_id !== orderId) {
            return;
          }
          if (frame.event === 'snapshot') {
            setSnapshot(data as unknown as TrackingSnapshot);
            pushLog('snapshot', `Authoritative snapshot (v${String(data.version ?? '?')}, ${String(data.status)})`);
          } else if (frame.event === 'replay') {
            const eventType = String(data.event_type ?? data.type ?? 'update');
            pushLog('replay', `Replayed ${eventType} (v${String(data.version ?? data.order_version ?? '?')})`);
          } else if (frame.event === 'location') {
            setSnapshot((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                rider_location: {
                  rider_id: String(data.rider_id ?? prev.assigned_rider_id ?? ''),
                  lat: Number(data.lat),
                  lng: Number(data.lng),
                  is_online: true,
                  is_stale: false,
                  age_seconds: 0,
                  updated_at: String(data.updated_at ?? new Date().toISOString()),
                  source: 'valkey_live',
                },
              };
            });
            pushLog(
              'location',
              `GPS ${Number(data.lat).toFixed(4)}, ${Number(data.lng).toFixed(4)}`,
            );
          } else if (frame.event === 'eta') {
            setSnapshot((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                eta: {
                  eta_seconds: (data.eta_seconds as number | null) ?? null,
                  eta_status: String(data.eta_status ?? 'UNKNOWN'),
                  distance_km: (data.distance_km as number | null) ?? null,
                  method: (data.method as string | null) ?? null,
                  road_factor: (data.road_factor as number | null) ?? null,
                  speed_kmh: (data.speed_kmh as number | null) ?? null,
                  disclaimer: prev.eta.disclaimer,
                },
              };
            });
            pushLog(
              'eta',
              data.eta_seconds !== null && data.eta_seconds !== undefined
                ? `ETA ${Math.round(Number(data.eta_seconds) / 60)}m (${String(data.eta_status)})`
                : `ETA unavailable (${String(data.eta_status)})`,
            );
          } else if (frame.event === 'status' || frame.event === 'dispatch') {
            setSnapshot((prev) => {
              if (!prev) return prev;
              const nextVer = typeof data.version === 'number' ? data.version : prev.version;
              if (nextVer < prev.version) return prev;
              return {
                ...prev,
                status: (data.status as TrackingSnapshot['status']) ?? prev.status,
                payment_status:
                  (data.payment_status as TrackingSnapshot['payment_status']) ?? prev.payment_status,
                dispatch_status:
                  (data.dispatch_status as TrackingSnapshot['dispatch_status']) ?? prev.dispatch_status,
                assigned_rider_id:
                  data.assigned_rider_id !== undefined
                    ? (data.assigned_rider_id as string | null)
                    : prev.assigned_rider_id,
                version: nextVer,
                rider_location:
                  data.rider_location !== undefined
                    ? (data.rider_location as TrackingSnapshot['rider_location'])
                    : prev.rider_location,
                eta:
                  data.eta && typeof data.eta === 'object'
                    ? (data.eta as TrackingSnapshot['eta'])
                    : prev.eta,
              };
            });
            pushLog(
              frame.event,
              `${String(data.status ?? '')} · dispatch ${String(data.dispatch_status ?? '')}`,
            );
          } else if (frame.event === 'rider_offline') {
            setSnapshot((prev) => {
              if (!prev || !prev.rider_location) return prev;
              return {
                ...prev,
                rider_location: {
                  ...prev.rider_location,
                  is_online: false,
                  is_stale: true,
                  age_seconds: (data.age_seconds as number | null) ?? prev.rider_location.age_seconds,
                },
              };
            });
            pushLog('rider_offline', `Rider silent >60s (${String(data.age_seconds ?? '?')}s ago)`);
          } else if (frame.event === 'done') {
            pushLog('done', `Terminal state reached (${String(data.status)})`);
            setConnectionState('disconnected');
          }
        } catch {
          // ignore malformed frame
        }
      },
    });

    return () => {
      ctrl.abort();
    };
  }, [orderId, enabled, onAuthExpired]);

  return { connectionState, snapshot, lastEventAt, events };
}
