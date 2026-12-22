import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, ListOrdered, Loader2, Map as MapIcon, X } from 'lucide-react';
import { AuthGate } from '@/components/auth/AuthGate';
import { OpsMetricsDrawer } from '@/components/dashboard/OpsMetricsDrawer';
import { TopControlBar } from '@/components/dashboard/TopControlBar';
import { LiveCityMap } from '@/components/map/LiveCityMap';
import { OrderQueuePanel } from '@/components/orders/OrderQueuePanel';
import { CustomerDashboard } from '@/components/roles/CustomerDashboard';
import { RestaurantDashboard } from '@/components/roles/RestaurantDashboard';
import { RiderDashboard } from '@/components/roles/RiderDashboard';
import { AiSupportDrawer } from '@/components/support/AiSupportDrawer';
import { useNowTicker } from '@/hooks/useNowTicker';
import { useOpsStream } from '@/hooks/useOpsStream';
import { useOrderTracking } from '@/hooks/useOrderTracking';
import { api, ApiError } from '@/lib/api';
import {
  clearEvalSandbox,
  clearSession,
  getEvalSandbox,
  getStoredToken,
  getStoredUser,
  isTokenExpiredClient,
  saveEvalSandbox,
  saveSession,
  type EvalSandboxActor,
  type EvalSandboxSession,
} from '@/lib/auth';
import { cn, estimateOrderEtaSeconds, formatEta, shortId } from '@/lib/utils';
import type { AuthUser } from '@/types/api';

interface ToastState {
  tone: 'success' | 'error' | 'info';
  message: string;
}

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(() => {
    const token = getStoredToken();
    const stored = getStoredUser();
    if (!token || !stored || isTokenExpiredClient(token)) {
      return null;
    }
    return stored;
  });
  const [evalSandbox, setEvalSandbox] = useState<EvalSandboxSession | null>(() => getEvalSandbox());
  const [expiredMessage, setExpiredMessage] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [opsOpen, setOpsOpen] = useState(false);
  const [mobileView, setMobileView] = useState<'map' | 'orders'>('map');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const showToast = useCallback((tone: ToastState['tone'], message: string) => {
    setToast({ tone, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 5000);
    return () => window.clearTimeout(id);
  }, [toast]);

  const handleAuthExpired = useCallback(() => {
    clearSession();
    setUser(null);
    setExpiredMessage('Session expired or unauthorized. Please sign in again.');
  }, []);

  const handleSignOut = useCallback(() => {
    clearSession();
    clearEvalSandbox();
    setEvalSandbox(null);
    setUser(null);
    setSelectedOrderId(null);
    setAiOpen(false);
    setOpsOpen(false);
    setExpiredMessage(null);
  }, []);

  const handleAuthenticated = useCallback((token: string, authUser: AuthUser) => {
    saveSession(token, authUser);
    setUser(authUser);
    setExpiredMessage(null);
  }, []);

  const handleStartEvalSandbox = useCallback(
    (sandbox: EvalSandboxSession, firstToken: string, firstUser: AuthUser) => {
      saveEvalSandbox(sandbox);
      setEvalSandbox(sandbox);
      saveSession(firstToken, firstUser);
      setUser(firstUser);
      setExpiredMessage(null);
    },
    [],
  );

  const handleSwitchEvalActor = useCallback(
    async (actor: EvalSandboxActor) => {
      try {
        const profile = await api.me(actor.token);
        saveSession(actor.token, profile);
        setSelectedOrderId(null);
        setAiOpen(false);
        setOpsOpen(false);
        setUser(profile);
      } catch {
        handleAuthExpired();
      }
    },
    [handleAuthExpired],
  );

  // Close slide-over drawers on Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAiOpen(false);
        setOpsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const isAdmin = user?.role === 'admin';
  const ops = useOpsStream(isAdmin, handleAuthExpired);
  const tracking = useOrderTracking(selectedOrderId, isAdmin, handleAuthExpired);
  const nowMs = useNowTicker(1000);

  const ridersById = useMemo(
    () => new Map(ops.riders.map((r) => [r.id, r])),
    [ops.riders],
  );

  const selectedOrder = useMemo(
    () => (selectedOrderId ? ops.orders.find((o) => o.id === selectedOrderId) ?? null : null),
    [ops.orders, selectedOrderId],
  );

  const totalRiderCapacity = useMemo(
    () => ops.riders.reduce((sum, r) => sum + r.capacity, 0),
    [ops.riders],
  );

  const avgEtaSeconds = useMemo(() => {
    const vals: number[] = [];
    for (const o of ops.orders) {
      if (o.status !== 'READY' && o.status !== 'PICKED_UP') continue;
      const r = o.assigned_rider_id ? ridersById.get(o.assigned_rider_id) : undefined;
      const eta = estimateOrderEtaSeconds(
        o.status,
        o.pickup,
        o.dropoff,
        r?.location ? { lat: r.location.lat, lng: r.location.lng, isOnline: r.is_online } : null,
      );
      if (eta !== null) vals.push(eta);
    }
    if (vals.length === 0) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  }, [ops.orders, ridersById]);

  const handleSpawnActors = useCallback(async () => {
    setBusyAction('spawn');
    try {
      const res = await api.spawnActors({
        riders: 5,
        restaurants: 2,
        customers: 5,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });
      showToast(
        'success',
        `Provisioned ${res.riders.length} riders, ${res.restaurants.length} restaurants, ${res.customers.length} customers.`,
      );
      await ops.refreshNow();
    } catch (err) {
      showToast(
        'error',
        err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to spawn actors.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [ops, showToast]);

  const handlePayOrder = useCallback(
    async (orderId: string) => {
      setBusyAction('pay');
      setBusyOrderId(orderId);
      try {
        const res = await api.demoPay(orderId);
        showToast(
          'success',
          `Signed webhook ${shortId(res.event_id, 14)} → payment ${res.payment_status}${res.duplicate ? ' (idempotent duplicate)' : ''}.`,
        );
        await ops.refreshNow();
      } catch (err) {
        showToast(
          'error',
          err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to sign payment webhook.',
        );
      } finally {
        setBusyAction(null);
        setBusyOrderId(null);
      }
    },
    [ops, showToast],
  );

  const handleReassignOrder = useCallback(
    async (orderId: string) => {
      setBusyOrderId(orderId);
      try {
        await api.reassignOrder(orderId);
        showToast('success', `Order #${shortId(orderId)} released & re-queued for dispatch.`);
        await ops.refreshNow();
      } catch (err) {
        showToast(
          'error',
          err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to reassign order.',
        );
      } finally {
        setBusyOrderId(null);
      }
    },
    [ops, showToast],
  );

  const handleToggleSim = useCallback(async () => {
    setBusyAction('sim');
    try {
      if (ops.simStatus?.running) {
        await api.stopSim();
        showToast('info', 'Stopping live simulator gracefully…');
      } else {
        await api.startSim({ riders: 15, orders: 12, restaurants: 4, capacity: 2 });
        showToast('success', 'Started live simulator (15 riders, 12 orders over real HTTP APIs).');
      }
      await ops.refreshSimStatus();
      await ops.refreshNow();
    } catch (err) {
      showToast(
        'error',
        err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to toggle simulator.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [ops, showToast]);

  if (!user) {
    return (
      <AuthGate
        expiredMessage={expiredMessage}
        onAuthenticated={handleAuthenticated}
        onStartEvalSandbox={handleStartEvalSandbox}
      />
    );
  }

  if (user.role === 'customer') {
    return (
      <CustomerDashboard
        user={user}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  if (user.role === 'restaurant') {
    return (
      <RestaurantDashboard
        user={user}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  if (user.role === 'rider') {
    return (
      <RiderDashboard
        user={user}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  const activeOrders = ops.metrics
    ? (ops.metrics.ordersByStatus.PLACED ?? 0) +
      (ops.metrics.ordersByStatus.ACCEPTED ?? 0) +
      (ops.metrics.ordersByStatus.READY ?? 0) +
      (ops.metrics.ordersByStatus.PICKED_UP ?? 0)
    : 0;

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#09090B] text-zinc-100">
      {/* PANEL 1: Top Control Bar */}
      <TopControlBar
        connectionState={ops.connectionState}
        metrics={ops.metrics}
        orders={ops.orders}
        avgEtaSeconds={avgEtaSeconds}
        totalRiderCapacity={totalRiderCapacity}
        simStatus={ops.simStatus}
        selectedOrder={selectedOrder}
        busyAction={busyAction}
        onSpawnActors={() => void handleSpawnActors()}
        onFirePayment={() => selectedOrder && void handlePayOrder(selectedOrder.id)}
        onToggleSim={() => void handleToggleSim()}
        onOpenOps={() => {
          setAiOpen(false);
          setOpsOpen(true);
        }}
        onOpenAi={() => {
          setOpsOpen(false);
          setAiOpen(true);
        }}
        onSignOut={handleSignOut}
      />

      {/* Mobile KPI Strip + View Toggle (< lg) */}
      <div className="lg:hidden border-b border-[#27272A] bg-[#18181B] px-3 py-1.5 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-3 text-[10px] font-mono-tabular overflow-x-auto">
          <span className="text-blue-400">ACT {activeOrders}</span>
          <span className="text-emerald-400">
            RDR {ops.metrics?.ridersOnline ?? 0}/{ops.metrics?.ridersTotal ?? 0}
          </span>
          <span className="text-amber-400">OFF {ops.metrics?.pendingOffers ?? 0}</span>
          <span className="text-zinc-300">ETA {formatEta(avgEtaSeconds)}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setMobileView('map')}
            className={cn(
              'px-2 py-0.5 rounded text-[10px] font-medium inline-flex items-center gap-1 border',
              mobileView === 'map'
                ? 'bg-zinc-100 text-zinc-950 border-zinc-200'
                : 'bg-[#09090B] text-zinc-400 border-[#27272A]',
            )}
          >
            <MapIcon className="h-3 w-3" /> Map
          </button>
          <button
            type="button"
            onClick={() => setMobileView('orders')}
            className={cn(
              'px-2 py-0.5 rounded text-[10px] font-medium inline-flex items-center gap-1 border',
              mobileView === 'orders'
                ? 'bg-zinc-100 text-zinc-950 border-zinc-200'
                : 'bg-[#09090B] text-zinc-400 border-[#27272A]',
            )}
          >
            <ListOrdered className="h-3 w-3" /> Orders
          </button>
        </div>
      </div>

      {/* Transient Alert / Cold-Start Banner */}
      {(ops.error || (ops.isLoading && ops.isColdStart)) && (
        <div
          className={cn(
            'px-3 py-1.5 text-[11px] flex items-center justify-between gap-2 border-b shrink-0',
            ops.error
              ? 'bg-red-500/10 border-red-500/25 text-red-300'
              : 'bg-amber-500/10 border-amber-500/25 text-amber-300',
          )}
        >
          <span className="flex items-center gap-1.5">
            {ops.error ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            )}
            {ops.error ?? 'Backend is waking from Render free-tier sleep (~30s). Connecting live stream…'}
          </span>
        </div>
      )}

      {/* Main Split Workspace: PANEL 2 (Live Map) + PANEL 3 (Order Queue) */}
      <main className="flex-1 min-h-0 flex relative overflow-hidden">
        <div
          className={cn(
            'flex-1 min-w-0 h-full',
            mobileView === 'orders' ? 'hidden lg:block' : 'block',
          )}
        >
          <LiveCityMap
            riders={ops.riders}
            riderTrails={ops.riderTrails}
            orders={ops.orders}
            restaurants={ops.restaurants}
            activeBatches={ops.activeBatches}
            selectedOrder={selectedOrder}
            tracking={tracking}
            onSelectOrder={setSelectedOrderId}
          />
        </div>

        <div
          className={cn(
            'w-full lg:w-[340px] xl:w-[368px] shrink-0 h-full',
            mobileView === 'map' ? 'hidden lg:block' : 'block',
          )}
        >
          <OrderQueuePanel
            orders={ops.orders}
            ridersById={ridersById}
            selectedOrderId={selectedOrderId}
            nowMs={nowMs}
            busyOrderId={busyOrderId}
            onSelectOrder={(id) => {
              setSelectedOrderId(id);
              setMobileView('map');
            }}
            onOpenAiForOrder={(id) => {
              setSelectedOrderId(id);
              setOpsOpen(false);
              setAiOpen(true);
            }}
            onPayOrder={(id) => void handlePayOrder(id)}
            onReassignOrder={(id) => void handleReassignOrder(id)}
          />
        </div>
      </main>

      {/* PANEL 4: Grounded AI Support Slide-over Drawer */}
      <AiSupportDrawer
        open={aiOpen}
        orders={ops.orders}
        selectedOrderId={selectedOrderId}
        onSelectOrderId={setSelectedOrderId}
        onClose={() => setAiOpen(false)}
      />

      {/* Operational Metrics, Surge & Batching Inspector */}
      <OpsMetricsDrawer
        open={opsOpen}
        metrics={ops.metrics}
        surgeZones={ops.surgeZones}
        activeBatches={ops.activeBatches}
        simStatus={ops.simStatus}
        lastSyncedAt={ops.lastSyncedAt}
        onClose={() => setOpsOpen(false)}
      />

      {/* Action Toast */}
      {toast && (
        <div
          role="status"
          className={cn(
            'fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 rounded-md border px-3 py-2 text-xs max-w-[92vw]',
            toast.tone === 'success'
              ? 'bg-[#18181B] border-emerald-500/40 text-emerald-300'
              : toast.tone === 'error'
                ? 'bg-[#18181B] border-red-500/40 text-red-300'
                : 'bg-[#18181B] border-[#27272A] text-zinc-200',
          )}
        >
          {toast.tone === 'success' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate">{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-zinc-500 hover:text-zinc-200 ml-1 cursor-pointer"
            aria-label="Dismiss notification"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
