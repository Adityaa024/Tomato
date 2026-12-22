import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Layers,
  Navigation,
  PackageCheck,
  Radio,
  RefreshCw,
  Timer,
  XCircle,
} from 'lucide-react';
import { RoleShellHeader } from '@/components/roles/RoleShellHeader';
import { MiniOrderMap } from '@/components/roles/MiniOrderMap';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useNowTicker } from '@/hooks/useNowTicker';
import { api, ApiError } from '@/lib/api';
import { cn, formatCoord, formatCountdown, shortId, statusColorClasses } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { ActorOrder, AuthUser, RiderOfferItem, RiderSummary } from '@/types/api';

interface RiderDashboardProps {
  user: AuthUser;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function RiderDashboard({
  user,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: RiderDashboardProps) {
  const riderId = user.rider_id ?? '';
  const [summary, setSummary] = useState<RiderSummary | null>(null);
  const [offers, setOffers] = useState<RiderOfferItem[]>([]);
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  // GPS broadcaster (explicit toggle: browser geolocation OR clearly-labelled simulated GPS)
  const [gpsActive, setGpsActive] = useState(false);
  const [gpsMode, setGpsMode] = useState<'simulated' | 'browser'>('simulated');
  const [lastPingAt, setLastPingAt] = useState<string | null>(null);
  const [simPos, setSimPos] = useState({ lat: 28.6142, lng: 77.2094 });
  const simPosRef = useRef(simPos);
  simPosRef.current = simPos;

  const nowMs = useNowTicker(1000);

  const loadAll = useCallback(async () => {
    if (!riderId) return;
    try {
      const [sumRes, offRes, ordRes] = await Promise.all([
        api.getRiderSummary(riderId),
        api.getRiderOffers(riderId),
        api.listMyOrders(50),
      ]);
      setSummary(sumRes);
      setOffers(offRes.offers);
      setOrders(ordRes.orders);
      if (sumRes.location) {
        setSimPos({ lat: sumRes.location.lat, lng: sumRes.location.lng });
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        onAuthExpired();
        return;
      }
    }
  }, [riderId, onAuthExpired]);

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadAll();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  const sendPing = useCallback(async () => {
    if (!riderId) return;

    if (gpsMode === 'browser' && 'geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          try {
            await api.updateRiderLocation(riderId, {
              lat: Number(pos.coords.latitude.toFixed(6)),
              lng: Number(pos.coords.longitude.toFixed(6)),
            });
            setLastPingAt(new Date().toISOString());
            void loadAll();
          } catch (err) {
            setNotice({
              tone: 'err',
              text: err instanceof ApiError ? err.message : 'Location update failed.',
            });
          }
        },
        (geoErr) => {
          setNotice({ tone: 'err', text: `Geolocation denied: ${geoErr.message}. Switch to Simulated GPS.` });
          setGpsActive(false);
        },
        { enableHighAccuracy: true, timeout: 4500 },
      );
      return;
    }

    // Clearly-labelled simulated GPS step (moves smoothly near city center)
    const nextLat = Number((simPosRef.current.lat + (Math.random() - 0.5) * 0.0008).toFixed(6));
    const nextLng = Number((simPosRef.current.lng + (Math.random() - 0.5) * 0.0008).toFixed(6));
    setSimPos({ lat: nextLat, lng: nextLng });
    try {
      await api.updateRiderLocation(riderId, { lat: nextLat, lng: nextLng });
      setLastPingAt(new Date().toISOString());
      void loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? err.message : 'Simulated GPS ping failed.',
      });
    }
  }, [riderId, gpsMode, loadAll]);

  useEffect(() => {
    if (!gpsActive) return;
    void sendPing();
    const id = window.setInterval(() => void sendPing(), 5000);
    return () => window.clearInterval(id);
  }, [gpsActive, sendPing]);

  async function handleAccept(offerId: string) {
    setBusy(`acc-${offerId}`);
    setNotice(null);
    try {
      await api.acceptRiderOffer(riderId, offerId);
      setNotice({ tone: 'ok', text: `Offer #${shortId(offerId)} accepted!` });
      await loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Accept failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleDecline(offerId: string) {
    setBusy(`dec-${offerId}`);
    setNotice(null);
    try {
      await api.declineRiderOffer(riderId, offerId);
      setNotice({ tone: 'ok', text: `Offer declined — order re-dispatched to next rider.` });
      await loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Decline failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleOrderStatus(orderId: string, status: 'PICKED_UP' | 'DELIVERED') {
    setBusy(`ord-${orderId}`);
    setNotice(null);
    try {
      await api.updateOrderStatus(orderId, status);
      setNotice({ tone: 'ok', text: `Order #${shortId(orderId)} marked ${status}.` });
      await loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Status update failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  const activeOrders = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
  const completedOrders = orders.filter((o) => o.status === 'DELIVERED');
  const primaryOrder = activeOrders[0] ?? null;
  const usedSlots = (summary?.active_count ?? 0) + (summary?.reserved_count ?? 0);
  const cap = summary?.capacity ?? 2;
  const utilPct = Math.min(100, Math.round((usedSlots / Math.max(1, cap)) * 100));

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-100 flex flex-col">
      <RoleShellHeader
        user={user}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={onSwitchEvalActor}
        onSignOut={onSignOut}
        rightSlot={
          <Button size="xs" variant="outline" onClick={() => void loadAll()}>
            <RefreshCw className="h-3 w-3" /> Refresh
          </Button>
        }
      />

      {notice && (
        <div
          className={cn(
            'px-4 py-2 text-xs flex items-center gap-2 border-b',
            notice.tone === 'ok'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-red-500/10 border-red-500/30 text-red-300',
          )}
        >
          {notice.tone === 'ok' ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertCircle className="h-3.5 w-3.5" />}
          {notice.text}
        </div>
      )}

      <main className="flex-1 max-w-3xl w-full mx-auto p-3 sm:p-4 space-y-4">
        {/* Status & GPS Broadcaster Card */}
        <section className="rounded-lg border border-[#27272A] bg-[#18181B] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge variant={summary?.is_online ? 'emerald' : 'red'}>
                <Radio className="h-3 w-3" />
                {summary?.is_online ? 'ONLINE' : 'OFFLINE (>60s)'}
              </Badge>
              <span className="font-mono-tabular text-[11px] text-zinc-400">
                {summary?.location
                  ? `${formatCoord(summary.location.lat)}, ${formatCoord(summary.location.lng)}`
                  : 'No GPS yet'}
              </span>
            </div>
            <span className="font-mono-tabular text-[11px] text-zinc-300">
              Cap {summary?.active_count ?? 0}+{summary?.reserved_count ?? 0}r / {cap}
            </span>
          </div>

          <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
            <div
              className={cn('h-full transition-all', utilPct >= 100 ? 'bg-amber-400' : 'bg-blue-400')}
              style={{ width: `${utilPct}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-1 rounded border border-[#27272A] bg-[#09090B] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setGpsMode('simulated')}
                className={cn(
                  'px-2 py-1 rounded cursor-pointer font-medium',
                  gpsMode === 'simulated' ? 'bg-amber-500/20 text-amber-300' : 'text-zinc-400',
                )}
              >
                Simulated GPS (Demo)
              </button>
              <button
                type="button"
                onClick={() => setGpsMode('browser')}
                className={cn(
                  'px-2 py-1 rounded cursor-pointer font-medium',
                  gpsMode === 'browser' ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-400',
                )}
              >
                Browser GPS
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="outline" onClick={() => void sendPing()}>
                <Navigation className="h-3 w-3" /> Ping Once
              </Button>
              <Button
                size="xs"
                variant={gpsActive ? 'danger' : 'emerald'}
                onClick={() => setGpsActive((v) => !v)}
              >
                <Radio className="h-3 w-3" />
                {gpsActive ? 'Stop 5s GPS' : 'Go Online (5s GPS)'}
              </Button>
            </div>
          </div>

          {lastPingAt && (
            <div className="text-[10px] text-zinc-500 font-mono-tabular">
              Last {gpsMode === 'simulated' ? 'simulated' : 'browser'} ping sent at{' '}
              {new Date(lastPingAt).toLocaleTimeString()}
            </div>
          )}
        </section>

        {/* Incoming Offers (30s authoritative countdown) */}
        <section className="rounded-lg border border-[#27272A] bg-[#18181B] overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#27272A] flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200 flex items-center gap-1.5">
              <Timer className="h-3.5 w-3.5 text-amber-400" /> Incoming Offers ({offers.length})
            </h2>
            <span className="text-[10px] text-zinc-500">30s server deadline</span>
          </div>

          {offers.length === 0 ? (
            <div className="p-5 text-center text-xs text-zinc-500">
              {summary?.is_online
                ? 'Listening for nearest-order dispatch offers…'
                : 'Go Online above to receive dispatch offers.'}
            </div>
          ) : (
            <div className="divide-y divide-[#27272A]">
              {offers.map((off) => {
                const sec = off.expires_at ? formatCountdown(off.expires_at, nowMs) : null;
                return (
                  <div key={off.offer_id} className="p-4 flex items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular text-xs font-semibold text-zinc-100">
                          Order #{shortId(off.order_id)}
                        </span>
                        {sec !== null && (
                          <Badge variant={sec <= 5 ? 'red' : 'amber'}>
                            <Timer className="h-2.5 w-2.5" />
                            {sec > 0 ? `${sec}s` : 'Expiring…'}
                          </Badge>
                        )}
                      </div>
                      <div className="text-[10px] text-zinc-400 font-mono-tabular mt-0.5">
                        Offer #{shortId(off.offer_id)}
                        {off.distance_km !== undefined ? ` · ${off.distance_km.toFixed(2)} km` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="emerald"
                        disabled={busy !== null}
                        onClick={() => void handleAccept(off.offer_id)}
                      >
                        <CheckCircle2 className="h-3 w-3" /> Accept
                      </Button>
                      <Button
                        size="xs"
                        variant="danger"
                        disabled={busy !== null}
                        onClick={() => void handleDecline(off.offer_id)}
                      >
                        <XCircle className="h-3 w-3" /> Decline
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Active Assigned Orders + Batch Route */}
        <section className="rounded-lg border border-[#27272A] bg-[#18181B] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200 flex items-center gap-1.5">
              <PackageCheck className="h-3.5 w-3.5 text-blue-400" /> Active Deliveries ({activeOrders.length})
            </h2>
            {summary?.active_batch && (
              <Badge variant="blue">
                <Layers className="h-2.5 w-2.5" />
                Batch {shortId(summary.active_batch.id, 5)} · {summary.active_batch.detour_ratio.toFixed(2)}×
              </Badge>
            )}
          </div>

          {activeOrders.length === 0 ? (
            <div className="p-4 text-center text-xs text-zinc-500">
              No active deliveries. Accept an incoming offer above.
            </div>
          ) : (
            <>
              <MiniOrderMap
                pickup={primaryOrder?.pickup}
                dropoff={
                  primaryOrder ? { lat: primaryOrder.delivery.lat, lng: primaryOrder.delivery.lng } : null
                }
                riderLocation={
                  summary?.location
                    ? { lat: summary.location.lat, lng: summary.location.lng, isOnline: summary.is_online }
                    : null
                }
                routeStops={summary?.active_batch?.route_stops}
                className="h-56 w-full"
              />

              <div className="divide-y divide-[#27272A] rounded border border-[#27272A] bg-[#09090B]">
                {activeOrders.map((ord) => {
                  const st = statusColorClasses(ord.status);
                  return (
                    <div key={ord.id} className="p-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-tabular text-xs font-semibold text-zinc-100">
                            #{shortId(ord.id)}
                          </span>
                          <span className={cn('text-[10px] px-1.5 py-0.5 rounded border uppercase', st.bg, st.text, st.border)}>
                            {ord.status}
                          </span>
                        </div>
                        <div className="text-[10px] text-zinc-400 mt-0.5">
                          {ord.restaurant_name} → ({formatCoord(ord.delivery.lat)}, {formatCoord(ord.delivery.lng)})
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {ord.status === 'READY' && (
                          <Button
                            size="xs"
                            variant="amber"
                            disabled={busy === `ord-${ord.id}`}
                            onClick={() => void handleOrderStatus(ord.id, 'PICKED_UP')}
                          >
                            Mark PICKED_UP
                          </Button>
                        )}
                        {ord.status === 'PICKED_UP' && (
                          <Button
                            size="xs"
                            variant="emerald"
                            disabled={busy === `ord-${ord.id}`}
                            onClick={() => void handleOrderStatus(ord.id, 'DELIVERED')}
                          >
                            Mark DELIVERED
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>

        {completedOrders.length > 0 && (
          <section className="rounded-lg border border-[#27272A] bg-[#18181B] px-4 py-3 text-[11px] text-zinc-400">
            Completed deliveries: <span className="font-mono-tabular text-emerald-400 font-semibold">{completedOrders.length}</span>
          </section>
        )}
      </main>
    </div>
  );
}
