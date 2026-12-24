import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CreditCard,
  HelpCircle,
  Loader2,
  MapPin,
  Package,
  RefreshCw,
  ShoppingBag,
  Store,
  UserCircle2,
} from 'lucide-react';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DeliveryMap } from '@/components/shared/DeliveryMap';
import { DemoGuideBar } from '@/components/shared/DemoGuideBar';
import { IncidentReportModal } from '@/components/shared/IncidentPanel';
import { OrderAssistantPanel } from '@/components/shared/OrderAssistantPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useOrderTracking } from '@/hooks/useOrderTracking';
import { api, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
  friendlyDispatch,
  friendlyDisplayName,
  friendlyErrorMessage,
  friendlyEtaText,
  friendlyOrderRef,
  friendlyPartnerRef,
  friendlyPayment,
  friendlyRelativeTime,
  friendlyStatus,
  PRESET_ADDRESSES,
  PRESET_ORDER_AMOUNTS,
  statusBadgeVariant,
} from '@/lib/labels';
import { cn, haversineKm, ORDER_LIFECYCLE_STEPS } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { ActorOrder, AuthUser, RestaurantInfo } from '@/types/api';

type CustomerTab = 'orders' | 'track' | 'help' | 'profile';

interface CustomerAppProps {
  user: AuthUser;
  dark: boolean;
  onToggleTheme: () => void;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function CustomerApp({
  user,
  dark,
  onToggleTheme,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: CustomerAppProps) {
  const [tab, setTab] = useState<CustomerTab>('orders');
  const [restaurants, setRestaurants] = useState<RestaurantInfo[]>([]);
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [reportOrderId, setReportOrderId] = useState<string | null>(null);

  // Clean new order form (zero raw coords or idempotency keys visible by default!)
  const [restaurantId, setRestaurantId] = useState('');
  const [amount, setAmount] = useState<number>(499);
  const [addressId, setAddressId] = useState(PRESET_ADDRESSES[0]!.id);
  const [showAdvancedOrder, setShowAdvancedOrder] = useState(false);
  const [customLat, setCustomLat] = useState('28.4680');
  const [customLng, setCustomLng] = useState('77.0331');
  const [customKey, setCustomKey] = useState('');
  // Synchronous double-click lock + stable Idempotency-Key per form draft (regenerated only after success or input edit).
  const submittingRef = useRef(false);
  const draftKeyRef = useRef<string>(`order-${crypto.randomUUID()}`);

  useEffect(() => {
    draftKeyRef.current = `order-${crypto.randomUUID()}`;
  }, [restaurantId, amount, addressId, customLat, customLng]);

  const loadData = useCallback(async () => {
    try {
      const evalRestId = evalSandbox?.actors.find((a) => a.role === 'restaurant')?.id;
      const [restRes, ordRes] = await Promise.all([
        evalRestId ? api.getRestaurants({ ids: [evalRestId] }) : api.getRestaurants(),
        api.listMyOrders(50),
      ]);
      setRestaurants(restRes.restaurants);
      if (restRes.restaurants.length > 0 && !restaurantId) {
        const match = restRes.restaurants.find((r) => r.id === evalRestId) ?? restRes.restaurants[0]!;
        setRestaurantId(match.id);
        setCustomLat((match.lat + 0.0085).toFixed(4));
        setCustomLng((match.lng + 0.0065).toFixed(4));
      }
      setOrders(ordRes.orders);
      if (ordRes.orders.length > 0 && !selectedOrderId) {
        setSelectedOrderId(ordRes.orders[0]!.id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Unable to load orders.',
      });
    } finally {
      setLoading(false);
    }
  }, [restaurantId, selectedOrderId, evalSandbox, onAuthExpired]);

  useEffect(() => {
    void loadData();
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadData();
    }, 8000);
    return () => window.clearInterval(t);
  }, [loadData]);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) ?? orders[0] ?? null;
  const tracking = useOrderTracking(selectedOrder?.id ?? null, tab === 'track', onAuthExpired);

  // Sync live status changes into orders list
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
  }, [tracking.snapshot?.status, tracking.snapshot?.payment_status, tracking.snapshot?.dispatch_status, tracking.snapshot?.assigned_rider_id]);

  const activeRestaurant = restaurants.find((r) => r.id === restaurantId) ?? null;

  useEffect(() => {
    if (!activeRestaurant) return;
    setCustomLat((activeRestaurant.lat + 0.0085).toFixed(4));
    setCustomLng((activeRestaurant.lng + 0.0065).toFixed(4));
  }, [activeRestaurant?.id]);
  const isNearCentralDelhi =
    activeRestaurant === null ||
    (Math.abs(activeRestaurant.lat - 28.6139) < 0.08 && Math.abs(activeRestaurant.lng - 77.209) < 0.08);
  const addressOptions = isNearCentralDelhi
    ? PRESET_ADDRESSES
    : [
        { id: 'cp', label: 'City Center Plaza', detail: 'Nearby · ~1.2 km', lat: Number((activeRestaurant.lat + 0.0085).toFixed(4)), lng: Number((activeRestaurant.lng + 0.0065).toFixed(4)) },
        { id: 'kg', label: 'Park View Market', detail: 'Nearby · ~1.6 km', lat: Number((activeRestaurant.lat - 0.009).toFixed(4)), lng: Number((activeRestaurant.lng + 0.011).toFixed(4)) },
        { id: 'mp', label: 'Metro Station Gate 2', detail: 'Nearby · ~1.4 km', lat: Number((activeRestaurant.lat + 0.006).toFixed(4)), lng: Number((activeRestaurant.lng - 0.0105).toFixed(4)) },
        { id: 'ig', label: 'Greenway Residency', detail: 'Nearby · ~2.0 km', lat: Number((activeRestaurant.lat - 0.012).toFixed(4)), lng: Number((activeRestaurant.lng - 0.009).toFixed(4)) },
      ];

  async function handlePlaceOrder(e: React.FormEvent) {
    e.preventDefault();
    if (!restaurantId || submittingRef.current) return;
    submittingRef.current = true;
    setBusy('create');
    setNotice(null);
    const preset = addressOptions.find((a) => a.id === addressId) ?? addressOptions[0]!;
    const dropLat = showAdvancedOrder ? Number(customLat) : preset.lat;
    const dropLng = showAdvancedOrder ? Number(customLng) : preset.lng;
    if (!Number.isFinite(dropLat) || !Number.isFinite(dropLng) || dropLat < -85 || dropLat > 85 || dropLng < -180 || dropLng > 180) {
      submittingRef.current = false;
      setBusy(null);
      setNotice({ tone: 'err', text: 'Please enter valid delivery latitude and longitude coordinates.' });
      return;
    }
    const idemKey = showAdvancedOrder && customKey.trim() ? customKey.trim() : draftKeyRef.current;

    try {
      const created = await api.createOrder(idemKey, {
        restaurant_id: restaurantId,
        total: amount,
        delivery: {
          lat: dropLat,
          lng: dropLng,
          address: showAdvancedOrder ? 'Custom delivery pin' : preset.label,
        },
      });
      draftKeyRef.current = `order-${crypto.randomUUID()}`;
      setSelectedOrderId(created.id);
      setNotice({
        tone: 'ok',
        text: `${friendlyOrderRef(created.id)} placed! Next, tap Confirm Payment so the kitchen can start.`,
      });
      await loadData();
      setTab('track');
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not place your order.',
      });
    } finally {
      submittingRef.current = false;
      setBusy(null);
    }
  }

  async function handleConfirmPayment(orderId: string) {
    setBusy(`pay-${orderId}`);
    setNotice(null);
    try {
      await api.evalPayOrder(orderId);
      setNotice({
        tone: 'ok',
        text: 'Payment confirmed! Switch to the Restaurant view to accept and prepare the order.',
      });
      await loadData();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not confirm payment.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleCancel(orderId: string) {
    if (!window.confirm(`Cancel ${friendlyOrderRef(orderId)}?`)) return;
    setBusy(`cancel-${orderId}`);
    setNotice(null);
    try {
      await api.updateOrderStatus(orderId, 'CANCELLED', 'Cancelled by customer');
      setNotice({ tone: 'ok', text: `${friendlyOrderRef(orderId)} has been cancelled.` });
      await loadData();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not cancel this order.',
      });
    } finally {
      setBusy(null);
    }
  }

  const activeCount = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length;
  const navItems: NavItem[] = [
    { id: 'orders', label: 'My Orders', Icon: ShoppingBag, badge: activeCount },
    { id: 'track', label: 'Track Order', Icon: MapPin },
    { id: 'help', label: 'Help', Icon: HelpCircle },
    { id: 'profile', label: 'Profile', Icon: UserCircle2 },
  ];

  const pageTitle =
    tab === 'orders' ? 'My Orders' : tab === 'track' ? 'Track Order' : tab === 'help' ? 'Help & Support' : 'Profile';

  const snap = tracking.snapshot;
  const currentSnap = snap && selectedOrder?.id === snap.order_id ? snap : null;
  const activeOrder = currentSnap
    ? {
        ...selectedOrder!,
        status: currentSnap.status,
        payment_status: currentSnap.payment_status,
        dispatch_status: currentSnap.dispatch_status,
        assigned_rider_id: currentSnap.assigned_rider_id,
      }
    : selectedOrder;
  const stepIndex = activeOrder ? ORDER_LIFECYCLE_STEPS.indexOf(activeOrder.status) : -1;
  const activeOrderDistanceKm = activeOrder
    ? haversineKm(
        activeOrder.pickup.lat,
        activeOrder.pickup.lng,
        activeOrder.delivery.lat,
        activeOrder.delivery.lng,
      )
    : null;
  const demoStepIndex = !activeOrder
    ? 0
    : activeOrder.status === 'DELIVERED'
      ? 5
      : activeOrder.status === 'PICKED_UP' || (activeOrder.status === 'READY' && activeOrder.assigned_rider_id)
        ? 4
        : activeOrder.status === 'READY'
          ? 3
          : activeOrder.status === 'ACCEPTED' || activeOrder.payment_status === 'SUCCEEDED'
            ? 2
            : 1;
  const isTerminalOrder =
    activeOrder !== null && (activeOrder.status === 'DELIVERED' || activeOrder.status === 'CANCELLED');

  return (
    <AppShell
      user={user}
      roleTitle="Customer"
      pageTitle={pageTitle}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => setTab(id as CustomerTab)}
      liveState={tab === 'track' && activeOrder && !isTerminalOrder ? tracking.connectionState : undefined}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={onSwitchEvalActor}
      onSignOut={onSignOut}
      headerRight={
        <Button size="xs" variant="outline" onClick={() => void loadData()} aria-label="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Refresh</span>
        </Button>
      }
      subHeader={
        evalSandbox ? (
          <DemoGuideBar
            currentRole="customer"
            sandbox={evalSandbox}
            onSwitch={onSwitchEvalActor}
            activeStepIndex={demoStepIndex}
          />
        ) : undefined
      }
    >
      {notice && (
        <div
          className={cn(
            'mb-4 rounded-xl border px-4 py-3 text-sm flex items-center justify-between gap-2',
            notice.tone === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-500/10 dark:border-emerald-500/30 dark:text-emerald-200'
              : 'bg-red-50 border-red-200 text-red-800 dark:bg-red-500/10 dark:border-red-500/30 dark:text-red-200',
          )}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-medium underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1: MY ORDERS */}
      {tab === 'orders' && (
        <div className="max-w-5xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Place New Order Card */}
          <section className="lg:col-span-5 surface-card p-5 space-y-4 h-fit">
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">Place a new order</h2>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                Pick a kitchen, order value, and delivery spot.
              </p>
            </div>

            <form onSubmit={handlePlaceOrder} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  Restaurant
                </label>
                <select
                  required
                  value={restaurantId}
                  onChange={(e) => setRestaurantId(e.target.value)}
                  className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                >
                  {restaurants.length === 0 && <option value="">No restaurants available</option>}
                  {restaurants.map((r) => (
                    <option key={r.id} value={r.id}>
                      {friendlyDisplayName(r.name)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <span className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  Order total
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {PRESET_ORDER_AMOUNTS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      onClick={() => setAmount(p.value)}
                      className={cn(
                        'rounded-lg border p-2.5 text-center transition-all cursor-pointer',
                        amount === p.value
                          ? 'bg-[#FEF2F2] border-[#E23744] text-[#E23744] dark:bg-red-500/15 dark:text-red-300'
                          : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-gray-800 dark:text-gray-200 hover:bg-gray-50',
                      )}
                    >
                      <div className="text-sm font-semibold font-tabular">{p.label}</div>
                      <div className="text-[10px] text-gray-500 dark:text-gray-400">{p.subtitle}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  Deliver to
                </label>
                <div className="space-y-1.5">
                  {addressOptions.map((addr) => (
                    <button
                      key={addr.id}
                      type="button"
                      onClick={() => setAddressId(addr.id)}
                      className={cn(
                        'w-full flex items-center justify-between rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer',
                        addressId === addr.id
                          ? 'bg-[#FEF2F2] border-[#E23744] dark:bg-red-500/15'
                          : 'bg-[var(--bg-surface)] border-[var(--border-color)] hover:bg-gray-50 dark:hover:bg-[#20242D]',
                      )}
                    >
                      <div>
                        <p className="text-xs font-medium text-gray-900 dark:text-white">{addr.label}</p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400">{addr.detail}</p>
                      </div>
                      <span
                        className={cn(
                          'h-4 w-4 rounded-full border-2 shrink-0',
                          addressId === addr.id ? 'border-[#E23744] bg-[#E23744]' : 'border-gray-300',
                        )}
                      />
                    </button>
                  ))}
                </div>
              </div>

              {/* Hidden advanced fields for evaluators who want custom coordinates or replay keys */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowAdvancedOrder((v) => !v)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-800 cursor-pointer"
                >
                  {showAdvancedOrder ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  Advanced options
                </button>
                {showAdvancedOrder && (
                  <div className="mt-2 rounded-lg bg-[var(--bg-muted)] p-3 space-y-2 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] text-gray-500 mb-1">Latitude</label>
                        <input
                          value={customLat}
                          onChange={(e) => setCustomLat(e.target.value)}
                          className="w-full h-8 rounded border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-gray-500 mb-1">Longitude</label>
                        <input
                          value={customLng}
                          onChange={(e) => setCustomLng(e.target.value)}
                          className="w-full h-8 rounded border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-xs font-mono"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] text-gray-500 mb-1">Custom duplicate-protection key (optional)</label>
                      <input
                        value={customKey}
                        onChange={(e) => setCustomKey(e.target.value)}
                        placeholder="Leave blank to auto-generate"
                        className="w-full h-8 rounded border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-xs font-mono"
                      />
                    </div>
                  </div>
                )}
              </div>

              <Button type="submit" className="w-full h-11" disabled={busy === 'create' || !restaurantId}>
                {busy === 'create' ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Place Order'}
              </Button>
            </form>
          </section>

          {/* Order History List */}
          <section className="lg:col-span-7 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">Your orders</h2>
              <span className="text-xs text-gray-500">{orders.length} total</span>
            </div>

            {loading ? (
              <div className="surface-card p-8 text-center text-sm text-gray-500">Loading your orders…</div>
            ) : orders.length === 0 ? (
              <div className="surface-card p-10 text-center space-y-2">
                <Package className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No orders yet</p>
                <p className="text-xs text-gray-500">Place your first order on the left to watch live tracking in action.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {orders.map((order) => (
                  <div key={order.id} className="surface-card p-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="h-10 w-10 rounded-lg bg-[#FEF2F2] dark:bg-red-500/15 text-[#E23744] flex items-center justify-center shrink-0">
                          <Store className="h-5 w-5" />
                        </div>
                        <div className="min-w-0">
                          <h3 className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                            {friendlyDisplayName(order.restaurant_name)}
                          </h3>
                          <p className="text-xs text-gray-500 dark:text-gray-400">
                            {friendlyOrderRef(order.id)} · {friendlyRelativeTime(order.placed_at)}
                          </p>
                        </div>
                      </div>
                      <span className="text-sm font-semibold text-gray-900 dark:text-white font-tabular shrink-0">
                        {friendlyCurrency(order.total, order.currency)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={statusBadgeVariant(order.status)}>{friendlyStatus(order.status)}</Badge>
                      <Badge variant={order.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                        {friendlyPayment(order.payment_status)}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[var(--border-color)]">
                      <Button
                        size="sm"
                        variant="default"
                        onClick={() => {
                          setSelectedOrderId(order.id);
                          setTab('track');
                        }}
                      >
                        <MapPin className="h-3.5 w-3.5" /> Track Order
                      </Button>

                      {order.payment_status === 'PENDING' && order.status !== 'CANCELLED' && (
                        <Button
                          size="sm"
                          variant="emerald"
                          disabled={busy !== null}
                          onClick={() => void handleConfirmPayment(order.id)}
                        >
                          <CreditCard className="h-3.5 w-3.5" />
                          {busy === `pay-${order.id}` ? 'Confirming…' : 'Confirm Payment'}
                        </Button>
                      )}

                      {order.status === 'PLACED' && (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy !== null}
                          onClick={() => void handleCancel(order.id)}
                        >
                          Cancel Order
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: TRACK ORDER (Clean side-by-side delivery tracker card) */}
      {tab === 'track' && (
        <div className="max-w-5xl mx-auto">
          {!activeOrder ? (
            <div className="surface-card p-10 text-center space-y-3">
              <MapPin className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No order selected</p>
              <Button size="sm" onClick={() => setTab('orders')}>Go to My Orders</Button>
            </div>
          ) : (
            <div className="surface-card overflow-hidden grid grid-cols-1 lg:grid-cols-12">
              {/* Left: Order Progress & ETA */}
              <div className="lg:col-span-5 p-5 sm:p-6 space-y-5 border-b lg:border-b-0 lg:border-r border-[var(--border-color)]">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-bold tracking-tight text-gray-900 dark:text-white">
                      {friendlyStatus(activeOrder.status)}
                    </h2>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                      {friendlyDisplayName(activeOrder.restaurant_name)} · {friendlyOrderRef(activeOrder.id)}
                    </p>
                  </div>
                  <Badge variant={activeOrder.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                    {friendlyPayment(activeOrder.payment_status)}
                  </Badge>
                </div>

                {/* Out-of-range warning for legacy orders placed across distant cities */}
                {activeOrderDistanceKm !== null && activeOrderDistanceKm > 25 && (
                  <div className="rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 p-3 text-xs text-red-800 dark:text-red-200">
                    This order’s drop-off is <strong>{Math.round(activeOrderDistanceKm).toLocaleString()} km</strong> from the restaurant (outside normal city delivery range). Please cancel it and place a new local order.
                  </div>
                )}

                {/* Next Action Highlight Box */}
                {activeOrder.payment_status === 'PENDING' && activeOrder.status !== 'CANCELLED' && (
                  <div className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 p-3.5 space-y-2.5">
                    <p className="text-xs font-medium text-amber-900 dark:text-amber-200">
                      Confirm payment so the restaurant can start preparing your order.
                    </p>
                    <Button
                      size="sm"
                      variant="emerald"
                      disabled={busy !== null}
                      onClick={() => void handleConfirmPayment(activeOrder.id)}
                      className="w-full"
                    >
                      <CreditCard className="h-3.5 w-3.5" />{' '}
                      {busy === `pay-${activeOrder.id}`
                        ? 'Confirming…'
                        : `Confirm Payment (${friendlyCurrency(activeOrder.total, activeOrder.currency)})`}
                    </Button>
                  </div>
                )}

                {/* Travel & Partner Cards */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-xl bg-[var(--bg-muted)] p-3">
                    <p className="text-[11px] text-gray-500 dark:text-gray-400 flex items-center gap-1">
                      <Clock className="h-3 w-3" /> Estimated arrival
                    </p>
                    <p className="text-lg font-bold text-gray-900 dark:text-white font-tabular mt-0.5">
                      {friendlyEtaText(currentSnap?.eta.eta_seconds, activeOrder.status)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[var(--bg-muted)] p-3">
                    <p className="text-[11px] text-gray-500 dark:text-gray-400">Delivery partner</p>
                    <p className="text-sm font-semibold text-gray-900 dark:text-white mt-1 truncate">
                      {activeOrder.status === 'DELIVERED'
                        ? 'Delivered'
                        : activeOrder.status === 'CANCELLED'
                          ? 'Cancelled'
                          : activeOrder.assigned_rider_id
                            ? friendlyPartnerRef(activeOrder.assigned_rider_id)
                            : 'Assigning soon'}
                    </p>
                    <p className="text-[10px] text-gray-500 dark:text-gray-400">
                      {currentSnap?.rider_location
                        ? currentSnap.rider_location.is_online
                          ? 'Live location active'
                          : 'Signal paused (>1m)'
                        : friendlyDispatch(activeOrder.dispatch_status)}
                    </p>
                  </div>
                </div>

                {/* Vertical Human-Friendly Timeline */}
                {activeOrder.status !== 'CANCELLED' ? (
                  <ol className="space-y-3 pl-1">
                    {ORDER_LIFECYCLE_STEPS.map((step, i) => {
                      const done = i <= stepIndex;
                      const current = i === stepIndex;
                      return (
                        <li key={step} className="flex items-center gap-3">
                          <span
                            className={cn(
                              'h-6 w-6 rounded-full flex items-center justify-center shrink-0 text-[11px] font-semibold',
                              done
                                ? 'bg-emerald-600 text-white'
                                : 'bg-gray-100 text-gray-400 dark:bg-gray-800 dark:text-gray-500',
                              current && activeOrder.status !== 'DELIVERED' && 'ring-4 ring-emerald-500/20',
                            )}
                          >
                            {done ? <CheckCircle2 className="h-3.5 w-3.5" /> : i + 1}
                          </span>
                          <span
                            className={cn(
                              'text-sm',
                              done
                                ? 'font-semibold text-gray-900 dark:text-white'
                                : 'text-gray-400 dark:text-gray-500',
                            )}
                          >
                            {friendlyStatus(step)}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <div className="rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 p-3 text-sm font-medium text-red-700 dark:text-red-300">
                    This order was cancelled.
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-color)]">
                  <Button size="sm" variant="outline" className="flex-1" onClick={() => setTab('help')}>
                    <HelpCircle className="h-3.5 w-3.5" /> Need Help?
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setReportOrderId(activeOrder.id)}>
                    <AlertTriangle className="h-3.5 w-3.5" /> Report Issue
                  </Button>
                  {activeOrder.status === 'PLACED' && (
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy !== null}
                      onClick={() => void handleCancel(activeOrder.id)}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </div>

              {/* Right: Clean Interactive Map */}
              <div className="lg:col-span-7 p-3 lg:p-4 bg-[var(--bg-muted)]/40">
                <DeliveryMap
                  dark={dark}
                  className="h-[360px] lg:h-full lg:min-h-[460px] w-full"
                  pickup={activeOrder.pickup}
                  dropoff={{ lat: activeOrder.delivery.lat, lng: activeOrder.delivery.lng }}
                  riderLocation={
                    currentSnap?.rider_location
                      ? {
                          lat: currentSnap.rider_location.lat,
                          lng: currentSnap.rider_location.lng,
                          isOnline: currentSnap.rider_location.is_online,
                        }
                      : null
                  }
                  routeStops={currentSnap?.route_stops}
                  searching={activeOrder.status === 'READY' && !activeOrder.assigned_rider_id}
                  showFollowButton
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: HELP (Order Assistant) */}
      {tab === 'help' && (
        <div className="max-w-2xl mx-auto">
          <OrderAssistantPanel
            orders={orders}
            selectedOrderId={selectedOrderId}
            onSelectOrderId={setSelectedOrderId}
          />
        </div>
      )}

      {/* TAB 4: PROFILE */}
      {tab === 'profile' && (
        <div className="max-w-lg mx-auto surface-card p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="h-12 w-12 rounded-full bg-[#FEF2F2] text-[#E23744] flex items-center justify-center text-lg font-bold">
              {friendlyDisplayName(user.name).slice(0, 1).toUpperCase()}
            </div>
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">{friendlyDisplayName(user.name)}</h2>
              <p className="text-xs text-gray-500">{user.email ?? 'Demo Customer Account'}</p>
            </div>
          </div>
          <div className="border-t border-[var(--border-color)] pt-4 flex items-center justify-between text-sm">
            <span className="text-gray-600 dark:text-gray-300">Appearance</span>
            <Button size="sm" variant="outline" onClick={onToggleTheme}>
              {dark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            </Button>
          </div>
          <Button variant="danger" className="w-full" onClick={onSignOut}>
            Sign Out
          </Button>
        </div>
      )}
      {reportOrderId && (
        <IncidentReportModal
          orderId={reportOrderId}
          role="customer"
          onClose={() => setReportOrderId(null)}
        />
      )}
    </AppShell>
  );
}
