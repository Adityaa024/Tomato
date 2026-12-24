import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { connectAuthenticatedSse } from '@/lib/sse';
import type {
  ActiveBatch,
  AdminOrder,
  AdminRider,
  LiveMetricsSnapshot,
  OpsSnapshot,
  RestaurantInfo,
  SimStatus,
  StreamConnectionState,
  SurgeZone,
} from '@/types/api';

export interface RiderTrailSample {
  lng: number;
  lat: number;
  ts: number;
}

export interface OpsDataState {
  connectionState: StreamConnectionState;
  isLoading: boolean;
  isColdStart: boolean;
  error: string | null;
  rateLimitedUntil: number | null;
  lastSyncedAt: string | null;
  metrics: LiveMetricsSnapshot | null;
  orders: AdminOrder[];
  riders: AdminRider[];
  riderTrails: Record<string, RiderTrailSample[]>;
  surgeZones: SurgeZone[];
  activeBatches: ActiveBatch[];
  restaurants: RestaurantInfo[];
  simStatus: SimStatus | null;
  refreshNow: () => Promise<void>;
  refreshSimStatus: () => Promise<void>;
}

const MAX_TRAIL_POINTS = 18;
const FALLBACK_SYNC_MS = 10_000;

export function useOpsStream(enabled: boolean, onAuthExpired: () => void): OpsDataState {
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('disconnected');
  const [isLoading, setIsLoading] = useState(enabled);
  const [isColdStart, setIsColdStart] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rateLimitedUntil, setRateLimitedUntil] = useState<number | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const [metrics, setMetrics] = useState<LiveMetricsSnapshot | null>(null);
  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [riders, setRiders] = useState<AdminRider[]>([]);
  const [riderTrails, setRiderTrails] = useState<Record<string, RiderTrailSample[]>>({});
  const [surgeZones, setSurgeZones] = useState<SurgeZone[]>([]);
  const [activeBatches, setActiveBatches] = useState<ActiveBatch[]>([]);
  const [restaurants, setRestaurants] = useState<RestaurantInfo[]>([]);
  const [simStatus, setSimStatus] = useState<SimStatus | null>(null);

  const syncInFlightRef = useRef(false);
  const debouncedSyncRef = useRef<number | null>(null);
  const rateLimitedUntilRef = useRef<number | null>(null);
  const hasSnapshotRef = useRef(false);
  const mountedRef = useRef(true);

  const appendRiderTrails = useCallback((nextRiders: AdminRider[]) => {
    const now = Date.now();
    const onlineIds = new Set(nextRiders.filter((r) => r.is_online && r.location).map((r) => r.id));
    setRiderTrails((prev) => {
      const copy: Record<string, RiderTrailSample[]> = {};
      for (const r of nextRiders) {
        if (!r.location || !r.is_online) continue;
        const arr = prev[r.id] ? [...prev[r.id]!] : [];
        const last = arr[arr.length - 1];
        if (!last || last.lat !== r.location.lat || last.lng !== r.location.lng) {
          arr.push({ lng: r.location.lng, lat: r.location.lat, ts: now });
          if (arr.length > MAX_TRAIL_POINTS) arr.shift();
        }
        copy[r.id] = arr;
      }
      // Keep only online riders so memory stays bounded.
      for (const id of Object.keys(copy)) {
        if (!onlineIds.has(id)) delete copy[id];
      }
      return copy;
    });
  }, []);

  const refreshSimStatus = useCallback(async () => {
    if (!enabled) return;
    try {
      const status = await api.getSimStatus();
      if (mountedRef.current) setSimStatus(status);
    } catch {
      // Optional control route (e.g. if backend hasn't rolled over yet)
    }
  }, [enabled]);

  const refreshNow = useCallback(async () => {
    if (!enabled || syncInFlightRef.current) return;
    if (rateLimitedUntilRef.current && Date.now() < rateLimitedUntilRef.current) return;

    syncInFlightRef.current = true;
    try {
      const [snapRes, ordRes, ridRes] = await Promise.all([
        api.getOpsSnapshot(),
        api.getOrders(150),
        api.getRiders(250),
      ]);
      if (!mountedRef.current) return;

      const snap: OpsSnapshot = snapRes;
      setMetrics(snap.metrics);
      setSurgeZones(snap.surge_zones);
      setActiveBatches(snap.active_batches);
      if (snap.restaurants) setRestaurants(snap.restaurants);
      setOrders(ordRes.orders);
      setRiders(ridRes.riders);
      appendRiderTrails(ridRes.riders);
      setLastSyncedAt(new Date().toISOString());
      rateLimitedUntilRef.current = null;
      setRateLimitedUntil(null);
      setError(null);
      setIsColdStart(false);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError) {
        if (err.status === 401) {
          onAuthExpired();
          return;
        }
        if (err.status === 403) {
          setError('Access denied: administrator permissions are required.');
          return;
        }
        if (err.status === 429) {
          const waitSec = err.retryAfterSec ?? 10;
          const until = Date.now() + waitSec * 1000;
          rateLimitedUntilRef.current = until;
          setRateLimitedUntil(until);
          setError(`Rate limited (HTTP 429). Retrying automatically in ${waitSec}s.`);
          return;
        }
        setError(`${err.code}: ${err.message}`);
      } else {
        setError('Unable to reach backend. Check connection or cold-start status.');
      }
    } finally {
      syncInFlightRef.current = false;
      if (mountedRef.current) setIsLoading(false);
    }
  }, [enabled, appendRiderTrails, onAuthExpired]);

  const scheduleRefresh = useCallback(
    (delayMs = 800) => {
      if (debouncedSyncRef.current !== null) return;
      debouncedSyncRef.current = window.setTimeout(() => {
        debouncedSyncRef.current = null;
        void refreshNow();
      }, delayMs);
    },
    [refreshNow],
  );

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) {
      setConnectionState('disconnected');
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setError(null);

    // Show cold-start hint gently if initial load takes >3.5s (Render free tier wake-up)
    const coldTimer = window.setTimeout(() => {
      if (mountedRef.current) setIsColdStart(true);
    }, 3500);

    void refreshNow().finally(() => window.clearTimeout(coldTimer));
    void refreshSimStatus();

    const sseCtrl = new AbortController();
    void connectAuthenticatedSse({
      path: '/api/admin/ops/stream',
      signal: sseCtrl.signal,
      onStateChange: (state) => {
        if (mountedRef.current) setConnectionState(state);
      },
      onAuthExpired: () => {
        if (mountedRef.current) onAuthExpired();
      },
      onEvent: (frame) => {
        if (!mountedRef.current) return;
        try {
          const payload = JSON.parse(frame.data) as Record<string, unknown>;
          if (frame.event === 'snapshot') {
            setMetrics(payload as unknown as LiveMetricsSnapshot);
            setLastSyncedAt(new Date().toISOString());
            setIsColdStart(false);
            if (hasSnapshotRef.current) {
              // On SSE reconnect after transient disconnect, re-hydrate orders/riders/batches immediately.
              scheduleRefresh(50);
            } else {
              hasSnapshotRef.current = true;
            }
          } else if (frame.event === 'ops') {
          } else if (frame.event === 'ops') {
            // Incremental rider location ping -> update marker position immediately without extra API call!
            const riderId = typeof payload.rider_id === 'string' ? payload.rider_id : null;
            const lat = typeof payload.lat === 'number' ? payload.lat : null;
            const lng = typeof payload.lng === 'number' ? payload.lng : null;
            if (riderId && lat !== null && lng !== null) {
              setRiders((prev) => {
                const idx = prev.findIndex((r) => r.id === riderId);
                if (idx === -1) return prev;
                const copy = [...prev];
                copy[idx] = {
                  ...copy[idx]!,
                  is_online: true,
                  gps_status: 'ONLINE',
                  last_ping_age_seconds: 0,
                  location: { lat, lng },
                };
                return copy;
              });
              const ts = Date.now();
              setRiderTrails((prev) => {
                const arr = prev[riderId] ? [...prev[riderId]!] : [];
                const last = arr[arr.length - 1];
                if (!last || last.lat !== lat || last.lng !== lng) {
                  arr.push({ lng, lat, ts });
                  if (arr.length > MAX_TRAIL_POINTS) arr.shift();
                  return { ...prev, [riderId]: arr };
                }
                return prev;
              });
            }
            // Debounced snapshot refresh when offers/assignments/status change
            scheduleRefresh(1200);
          }
        } catch {
          // Ignore malformed frame
        }
      },
    });

    // Gentle low-frequency sync to keep order countdowns, offline states & sim stats fresh
    // without hammering the Render Free Tier CPU.
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshNow();
        void refreshSimStatus();
      }
    }, FALLBACK_SYNC_MS);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshNow();
        void refreshSimStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      mountedRef.current = false;
      hasSnapshotRef.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearTimeout(coldTimer);
      window.clearInterval(pollTimer);
      if (debouncedSyncRef.current !== null) {
        window.clearTimeout(debouncedSyncRef.current);
        debouncedSyncRef.current = null;
      }
      sseCtrl.abort();
    };
  }, [enabled, refreshNow, refreshSimStatus, scheduleRefresh, onAuthExpired]);

  return {
    connectionState,
    isLoading,
    isColdStart,
    error,
    rateLimitedUntil,
    lastSyncedAt,
    metrics,
    orders,
    riders,
    riderTrails,
    surgeZones,
    activeBatches,
    restaurants,
    simStatus,
    refreshNow,
    refreshSimStatus,
  };
}
