import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  ChefHat,
  History,
  Inbox,
  PackageCheck,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DemoGuideBar } from '@/components/shared/DemoGuideBar';
import { IncidentReportModal } from '@/components/shared/IncidentPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
  friendlyDispatch,
  friendlyErrorMessage,
  friendlyOrderRef,
  friendlyPartnerRef,
  friendlyPayment,
  friendlyRelativeTime,
  friendlyStatus,
  statusBadgeVariant,
} from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { ActorOrder, AuthUser, OrderStatus } from '@/types/api';

type RestTab = 'new' | 'preparing' | 'ready' | 'history';

interface RestaurantAppProps {
  user: AuthUser;
  dark: boolean;
  onToggleTheme: () => void;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function RestaurantApp({
  user,
  dark,
  onToggleTheme,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: RestaurantAppProps) {
  const [tab, setTab] = useState<RestTab>('new');
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [reportOrderId, setReportOrderId] = useState<string | null>(null);

  const loadOrders = useCallback(async () => {
    try {
      const res = await api.listMyOrders(80);
      setOrders(res.orders);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Failed to load orders.',
      });
    } finally {
      setLoading(false);
    }
  }, [onAuthExpired]);

  useEffect(() => {
    void loadOrders();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadOrders();
    }, 6000);
    return () => window.clearInterval(timer);
  }, [loadOrders]);

  async function moveOrder(orderId: string, status: OrderStatus) {
    if (status === 'CANCELLED' && !window.confirm(`Cancel ${friendlyOrderRef(orderId)}?`)) return;
    setBusyId(orderId);
    setNotice(null);
    try {
      await api.updateOrderStatus(
        orderId,
        status,
        status === 'CANCELLED' ? 'Cancelled by restaurant' : undefined,
      );
      setNotice({
        tone: 'ok',
        text:
          status === 'ACCEPTED'
            ? `${friendlyOrderRef(orderId)} accepted! Prepare it, then mark Ready for Pickup.`
            : status === 'READY'
              ? `${friendlyOrderRef(orderId)} is ready! We’re automatically finding the nearest delivery partner.`
              : `${friendlyOrderRef(orderId)} cancelled.`,
      });
      await loadOrders();
      if (status === 'ACCEPTED') setTab('preparing');
      if (status === 'READY') setTab('ready');
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not update order.',
      });
    } finally {
      setBusyId(null);
    }
  }

  const newOrders = orders.filter((o) => o.status === 'PLACED');
  const preparing = orders.filter((o) => o.status === 'ACCEPTED');
  const ready = orders.filter((o) => o.status === 'READY' || o.status === 'PICKED_UP');
  const history = orders.filter((o) => o.status === 'DELIVERED' || o.status === 'CANCELLED');

  const navItems: NavItem[] = [
    { id: 'new', label: 'New Orders', Icon: Inbox, badge: newOrders.length },
    { id: 'preparing', label: 'Preparing', Icon: ChefHat, badge: preparing.length },
    { id: 'ready', label: 'Ready for Pickup', Icon: PackageCheck, badge: ready.length },
    { id: 'history', label: 'Order History', Icon: History },
  ];

  const list = tab === 'new' ? newOrders : tab === 'preparing' ? preparing : tab === 'ready' ? ready : history;
  const pageTitle =
    tab === 'new'
      ? 'New Orders'
      : tab === 'preparing'
        ? 'Preparing'
        : tab === 'ready'
          ? 'Ready for Pickup'
          : 'Order History';

  return (
    <AppShell
      user={user}
      roleTitle="Restaurant"
      pageTitle={pageTitle}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => setTab(id as RestTab)}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={onSwitchEvalActor}
      onSignOut={onSignOut}
      headerRight={
        <Button size="xs" variant="outline" onClick={() => void loadOrders()} aria-label="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Refresh</span>
        </Button>
      }
      subHeader={
        evalSandbox ? (
          <DemoGuideBar currentRole="restaurant" sandbox={evalSandbox} onSwitch={onSwitchEvalActor} />
        ) : undefined
      }
    >
      <div className="max-w-4xl mx-auto space-y-4">
        {notice && (
          <div
            className={cn(
              'rounded-xl border px-4 py-3 text-sm flex items-center justify-between gap-2',
              notice.tone === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-500/10 dark:border-emerald-500/30 dark:text-emerald-200'
                : 'bg-red-50 border-red-200 text-red-800 dark:bg-red-500/10 dark:border-red-500/30 dark:text-red-200',
            )}
          >
            <span>{notice.text}</span>
            <button type="button" onClick={() => setNotice(null)} className="text-xs font-medium underline cursor-pointer">
              Dismiss
            </button>
          </div>
        )}

        {loading ? (
          <div className="surface-card p-10 text-center text-sm text-gray-500">Loading kitchen queue…</div>
        ) : list.length === 0 ? (
          <div className="surface-card p-12 text-center space-y-2">
            <ChefHat className="h-8 w-8 text-gray-300 mx-auto" />
            <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
              No orders in {pageTitle.toLowerCase()}
            </p>
            <p className="text-xs text-gray-500">
              {tab === 'new'
                ? 'Incoming customer orders will appear here automatically.'
                : 'Move orders forward as your kitchen completes each step.'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {list.map((order) => {
              const isPaid = order.payment_status === 'SUCCEEDED';
              return (
                <article key={order.id} className="surface-card p-5 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-base font-semibold text-gray-900 dark:text-white">
                          {friendlyOrderRef(order.id)}
                        </h3>
                        <Badge variant={statusBadgeVariant(order.status)}>
                          {friendlyStatus(order.status)}
                        </Badge>
                        <Badge variant={isPaid ? 'emerald' : 'amber'}>
                          {friendlyPayment(order.payment_status)}
                        </Badge>
                      </div>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                        Updated {friendlyRelativeTime(order.updated_at)} · {friendlyDispatch(order.dispatch_status)}
                      </p>
                    </div>
                    <span className="text-base font-bold text-gray-900 dark:text-white font-tabular">
                      {friendlyCurrency(order.total, order.currency)}
                    </span>
                  </div>

                  {order.assigned_rider_id && (
                    <div className="rounded-lg bg-blue-50 dark:bg-blue-500/10 border border-blue-100 dark:border-blue-500/20 px-3 py-2 text-xs text-blue-800 dark:text-blue-200 flex items-center gap-2">
                      <Bike className="h-4 w-4 shrink-0" />
                      <span>
                        <strong>{friendlyPartnerRef(order.assigned_rider_id)}</strong>{' '}
                        {order.status === 'PICKED_UP' ? 'has picked up this order.' : 'is heading to pick up this order.'}
                      </span>
                    </div>
                  )}

                  {!isPaid && order.status === 'PLACED' && (
                    <div className="rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                      Waiting for the customer to confirm payment before you can accept this order.
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-color)]">
                    {order.status === 'PLACED' && (
                      <Button
                        variant={isPaid ? 'emerald' : 'outline'}
                        size="sm"
                        disabled={busyId === order.id || !isPaid}
                        onClick={() => void moveOrder(order.id, 'ACCEPTED')}
                      >
                        <CheckCircle2 className="h-4 w-4" /> Accept Order
                      </Button>
                    )}

                    {order.status === 'ACCEPTED' && (
                      <Button
                        variant="amber"
                        size="sm"
                        disabled={busyId === order.id}
                        onClick={() => void moveOrder(order.id, 'READY')}
                      >
                        <PackageCheck className="h-4 w-4" /> Mark Ready for Pickup
                      </Button>
                    )}

                    {['PLACED', 'ACCEPTED', 'READY'].includes(order.status) && (
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={busyId === order.id}
                        onClick={() => void moveOrder(order.id, 'CANCELLED')}
                      >
                        <XCircle className="h-4 w-4" /> Cancel Order
                      </Button>
                    )}

                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setReportOrderId(order.id)}
                    >
                      <AlertTriangle className="h-3.5 w-3.5" /> Report Issue
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
      {reportOrderId && (
        <IncidentReportModal
          orderId={reportOrderId}
          role="restaurant"
          onClose={() => setReportOrderId(null)}
        />
      )}
    </AppShell>
  );
}
