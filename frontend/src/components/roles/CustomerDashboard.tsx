import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  CreditCard,
  Loader2,
  Plus,
  Radio,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { RoleShellHeader } from '@/components/roles/RoleShellHeader';
import { MiniOrderMap } from '@/components/roles/MiniOrderMap';
import { AiSupportDrawer } from '@/components/support/AiSupportDrawer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useOrderTracking } from '@/hooks/useOrderTracking';
import { api, ApiError } from '@/lib/api';
import {
  cn,
  formatCoord,
  formatEta,
  ORDER_LIFECYCLE_STEPS,
  shortId,
  statusColorClasses,
} from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { ActorOrder, AdminOrder, AuthUser, RestaurantInfo } from '@/types/api';

interface CustomerDashboardProps {
  user: AuthUser;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function CustomerDashboard({
  user,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: CustomerDashboardProps) {
  const [restaurants, setRestaurants] = useState<RestaurantInfo[]>([]);
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [aiOpen, setAiOpen] = useState(false);

  // Order creation state (no consumer menu/cart — pure order API + Idempotency-Key!)
  const [restaurantId, setRestaurantId] = useState('');
  const [total, setTotal] = useState('499');
  const [lat, setLat] = useState('28.6220');
  const [lng, setLng] = useState('77.2180');
  const [idemKey, setIdemKey] = useState(() => `ord-${Date.now()}`);

  const loadData = useCallback(async () => {
    try {
      const [restRes, ordRes] = await Promise.all([api.getRestaurants(), api.listMyOrders(50)]);
      setRestaurants(restRes.restaurants);
      if (restRes.restaurants.length > 0 && !restaurantId) {
        const evalRestId = evalSandbox?.actors.find((a) => a.role === 'restaurant')?.id;
        const match = restRes.restaurants.find((r) => r.id === evalRestId) ?? restRes.restaurants[0]!;
        setRestaurantId(match.id);
      }
      setOrders(ordRes.orders);
      if (ordRes.orders.length > 0 && !selectedOrderId) {
        setSelectedOrderId(ordRes.orders[0]!.id);
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? err.message : 'Failed to load orders.',
      });
    } finally {
      setLoading(false);
    }
  }, [restaurantId, selectedOrderId, evalSandbox, onAuthExpired]);

  useEffect(() => {
    void loadData();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadData();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [loadData]);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) ?? null;
  const tracking = useOrderTracking(selectedOrderId, true, onAuthExpired);

  // Sync status updates from live SSE into list
  useEffect(() => {
    const snap = tracking.snapshot;
    if (!snap) return;
    setOrders((prev) =>
      prev.map((o) =>
        o.id === snap.order_id
          ? {
              ...o,
              status: snap.status,
              payment_status: snap.payment_status,
              dispatch_status: snap.dispatch_status,
              assigned_rider_id: snap.assigned_rider_id,
            }
          : o,
      ),
    );
  }, [tracking.snapshot?.status, tracking.snapshot?.payment_status, tracking.snapshot?.assigned_rider_id]);

  async function handleCreateOrder(e: React.FormEvent) {
    e.preventDefault();
    if (!restaurantId) return;
    setBusy('create');
    setNotice(null);
    try {
      const created = await api.createOrder(idemKey.trim() || `ord-${Date.now()}`, {
        restaurant_id: restaurantId,
        total: Number(total),
        delivery: { lat: Number(lat), lng: Number(lng) },
      });
      setSelectedOrderId(created.id);
      setIdemKey(`ord-${Date.now()}`);
      setNotice({ tone: 'ok', text: `Order #${shortId(created.id)} created (${created.currency} ${created.total}).` });
      await loadData();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to create order.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handlePay(orderId: string) {
    setBusy(`pay-${orderId}`);
    setNotice(null);
    try {
      const res = await api.evalPayOrder(orderId);
      setNotice({
        tone: 'ok',
        text: `Signed payment webhook verified (${res.payment_status}). Restaurant can now accept!`,
      });
      await loadData();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Payment webhook failed.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleCancel(orderId: string) {
    setBusy(`cancel-${orderId}`);
    setNotice(null);
    try {
      await api.updateOrderStatus(orderId, 'CANCELLED', 'Cancelled by customer');
      setNotice({ tone: 'ok', text: `Order #${shortId(orderId)} cancelled.` });
      await loadData();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Cancellation rejected.',
      });
    } finally {
      setBusy(null);
    }
  }

  // Adapter for shared AiSupportDrawer
  const aiOrdersAdapter: AdminOrder[] = orders.map((o) => ({
    ...o,
    pending_offer: null,
    surge_multiplier: 1,
    delay_reason: { code: 'UNKNOWN', severity: 'none', evidence: '', elapsed_seconds: null, threshold_seconds: null },
    delivery: o.delivery,
    dropoff: { lat: o.delivery.lat, lng: o.delivery.lng },
  }));

  const snap = tracking.snapshot;
  const activeStep = selectedOrder ? ORDER_LIFECYCLE_STEPS.indexOf(selectedOrder.status) : -1;

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-100 flex flex-col">
      <RoleShellHeader
        user={user}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={onSwitchEvalActor}
        onSignOut={onSignOut}
        rightSlot={
          <>
            <Button size="xs" variant="outline" onClick={() => void loadData()}>
              <RefreshCw className="h-3 w-3" /> Refresh
            </Button>
            <Button size="xs" variant="emerald" onClick={() => setAiOpen(true)}>
              <Bot className="h-3 w-3" /> AI Support
            </Button>
          </>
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

      <main className="flex-1 max-w-6xl w-full mx-auto p-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: Create Order + History */}
        <div className="lg:col-span-5 space-y-4">
          <section className="rounded-lg border border-[#27272A] bg-[#18181B] p-4 space-y-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200 flex items-center gap-1.5">
              <Plus className="h-3.5 w-3.5 text-emerald-400" /> Create Idempotent Order
            </h2>
            <form onSubmit={handleCreateOrder} className="space-y-2.5">
              <div>
                <label className="block text-[10px] text-zinc-400 mb-1">Restaurant</label>
                <select
                  required
                  value={restaurantId}
                  onChange={(e) => setRestaurantId(e.target.value)}
                  className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs text-zinc-100"
                >
                  {restaurants.length === 0 && <option value="">No active restaurants</option>}
                  {restaurants.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.zone_id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-[10px] text-zinc-400 mb-1">Total (INR)</label>
                  <input
                    type="number"
                    min={1}
                    step="0.01"
                    required
                    value={total}
                    onChange={(e) => setTotal(e.target.value)}
                    className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2 text-xs font-mono-tabular text-zinc-100"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-zinc-400 mb-1">Drop Lat</label>
                  <input
                    type="number"
                    step="any"
                    required
                    value={lat}
                    onChange={(e) => setLat(e.target.value)}
                    className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2 text-xs font-mono-tabular text-zinc-100"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-zinc-400 mb-1">Drop Lng</label>
                  <input
                    type="number"
                    step="any"
                    required
                    value={lng}
                    onChange={(e) => setLng(e.target.value)}
                    className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2 text-xs font-mono-tabular text-zinc-100"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[10px] text-zinc-400 mb-1">
                  Idempotency-Key header
                </label>
                <input
                  required
                  value={idemKey}
                  onChange={(e) => setIdemKey(e.target.value)}
                  className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-[11px] font-mono-tabular text-zinc-200"
                />
              </div>
              <Button type="submit" variant="emerald" className="w-full h-8" disabled={busy === 'create' || !restaurantId}>
                {busy === 'create' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                POST /api/orders
              </Button>
            </form>
          </section>

          <section className="rounded-lg border border-[#27272A] bg-[#18181B] overflow-hidden">
            <div className="px-4 py-2.5 border-b border-[#27272A] flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200">My Orders</h2>
              <span className="font-mono-tabular text-[10px] text-zinc-500">{orders.length}</span>
            </div>
            {loading ? (
              <div className="p-6 text-center text-xs text-zinc-500">Loading orders…</div>
            ) : orders.length === 0 ? (
              <div className="p-6 text-center text-xs text-zinc-500">No orders yet. Create one above to test the lifecycle.</div>
            ) : (
              <div className="divide-y divide-[#27272A] max-h-[380px] overflow-y-auto">
                {orders.map((o) => {
                  const st = statusColorClasses(o.status);
                  return (
                    <button
                      key={o.id}
                      type="button"
                      onClick={() => setSelectedOrderId(o.id)}
                      className={cn(
                        'w-full text-left p-3 hover:bg-zinc-900/90 transition-colors cursor-pointer',
                        o.id === selectedOrderId && 'bg-zinc-800/80 border-l-2 border-l-emerald-400',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-tabular text-xs font-semibold text-zinc-100">
                          #{shortId(o.id)}
                        </span>
                        <span className={cn('text-[10px] px-1.5 py-0.5 rounded border uppercase', st.bg, st.text, st.border)}>
                          {o.status}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-zinc-400">
                        <span className="truncate">{o.restaurant_name}</span>
                        <span className="font-mono-tabular">{o.currency} {o.total.toFixed(0)}</span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <Badge variant={o.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                          PAY {o.payment_status}
                        </Badge>
                        {o.assigned_rider_id && (
                          <Badge variant="blue">R-{shortId(o.assigned_rider_id, 5)}</Badge>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right: Live Tracking + Timeline + Actions */}
        <div className="lg:col-span-7 space-y-4">
          {!selectedOrder ? (
            <div className="rounded-lg border border-dashed border-[#27272A] bg-[#18181B]/50 p-10 text-center text-xs text-zinc-500">
              Select or create an order to view live SSE tracking, ETA, and rider location.
            </div>
          ) : (
            <section className="rounded-lg border border-[#27272A] bg-[#18181B] p-4 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="font-mono-tabular text-sm font-semibold text-zinc-100">
                      Order #{shortId(selectedOrder.id)}
                    </h2>
                    <Badge variant={selectedOrder.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                      PAY {selectedOrder.payment_status}
                    </Badge>
                  </div>
                  <p className="text-[11px] text-zinc-400 mt-0.5">
                    {selectedOrder.restaurant_name} · {selectedOrder.currency} {selectedOrder.total.toFixed(2)}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {selectedOrder.payment_status === 'PENDING' && selectedOrder.status !== 'CANCELLED' && (
                    <Button
                      size="xs"
                      variant="emerald"
                      disabled={busy !== null}
                      onClick={() => void handlePay(selectedOrder.id)}
                    >
                      <CreditCard className="h-3 w-3" />
                      {busy === `pay-${selectedOrder.id}` ? 'Signing…' : 'Sign & Pay Webhook'}
                    </Button>
                  )}
                  {['PLACED', 'ACCEPTED', 'READY'].includes(selectedOrder.status) && (
                    <Button
                      size="xs"
                      variant="danger"
                      disabled={busy !== null}
                      onClick={() => void handleCancel(selectedOrder.id)}
                    >
                      <XCircle className="h-3 w-3" /> Cancel
                    </Button>
                  )}
                  <Button size="xs" variant="outline" onClick={() => setAiOpen(true)}>
                    <Bot className="h-3 w-3 text-emerald-400" /> Ask AI
                  </Button>
                </div>
              </div>

              {/* 5-step State Machine Timeline */}
              {selectedOrder.status !== 'CANCELLED' ? (
                <div className="grid grid-cols-5 gap-1.5">
                  {ORDER_LIFECYCLE_STEPS.map((step, i) => (
                    <div key={step} className="space-y-1">
                      <div
                        className={cn(
                          'h-1.5 rounded-full',
                          i <= activeStep
                            ? selectedOrder.status === 'DELIVERED'
                              ? 'bg-emerald-400'
                              : selectedOrder.status === 'PICKED_UP'
                                ? 'bg-blue-400'
                                : 'bg-amber-400'
                            : 'bg-zinc-800',
                        )}
                      />
                      <div className={cn('text-[9px] font-mono-tabular uppercase truncate', i <= activeStep ? 'text-zinc-200' : 'text-zinc-600')}>
                        {step}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300">
                  ORDER CANCELLED
                </div>
              )}

              {/* Live Metrics Row */}
              <div className="grid grid-cols-3 gap-2 text-[10px]">
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2.5">
                  <div className="text-zinc-500 uppercase text-[9px]">Live ETA</div>
                  <div className="font-mono-tabular text-sm font-semibold text-zinc-100 mt-0.5">
                    {formatEta(snap?.eta.eta_seconds)}
                  </div>
                  <div className="text-[9px] text-zinc-500 truncate">{snap?.eta.eta_status ?? 'Waiting…'}</div>
                </div>
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2.5">
                  <div className="text-zinc-500 uppercase text-[9px]">Assigned Rider</div>
                  <div className="font-mono-tabular text-sm font-semibold text-zinc-100 mt-0.5">
                    {snap?.assigned_rider_id ? shortId(snap.assigned_rider_id, 6) : '—'}
                  </div>
                  <div className="text-[9px] text-zinc-500">
                    {snap?.rider_location
                      ? `${formatCoord(snap.rider_location.lat)}, ${formatCoord(snap.rider_location.lng)}`
                      : 'No live GPS'}
                  </div>
                </div>
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2.5">
                  <div className="text-zinc-500 uppercase text-[9px]">SSE Tracking</div>
                  <div
                    className={cn(
                      'font-mono-tabular text-sm font-semibold mt-0.5 uppercase flex items-center gap-1',
                      tracking.connectionState === 'live' ? 'text-emerald-400' : 'text-amber-400',
                    )}
                  >
                    <Radio className="h-3.5 w-3.5" />
                    {tracking.connectionState}
                  </div>
                  <div className="text-[9px] text-zinc-500">{tracking.events.length} events</div>
                </div>
              </div>

              {/* Live MapLibre Tracking Map */}
              <MiniOrderMap
                pickup={selectedOrder.pickup}
                dropoff={{ lat: selectedOrder.delivery.lat, lng: selectedOrder.delivery.lng }}
                riderLocation={
                  snap?.rider_location
                    ? {
                        lat: snap.rider_location.lat,
                        lng: snap.rider_location.lng,
                        isOnline: snap.rider_location.is_online,
                      }
                    : null
                }
                routeStops={snap?.route_stops}
                className="h-72 w-full"
              />

              {/* Recent SSE Events */}
              {tracking.events.length > 0 && (
                <div className="rounded border border-[#27272A] bg-[#09090B] p-2.5 max-h-32 overflow-y-auto space-y-1">
                  {tracking.events.slice(0, 6).map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2 text-[10px] font-mono-tabular">
                      <span className="text-emerald-400 uppercase">{ev.type}</span>
                      <span className="text-zinc-400 truncate">{ev.summary}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </main>

      <AiSupportDrawer
        open={aiOpen}
        orders={aiOrdersAdapter}
        selectedOrderId={selectedOrderId}
        onSelectOrderId={setSelectedOrderId}
        onClose={() => setAiOpen(false)}
      />
    </div>
  );
}
