import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bike,
  CheckCircle2,
  ChefHat,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { RoleShellHeader } from '@/components/roles/RoleShellHeader';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { cn, formatAge, shortId, statusColorClasses } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { ActorOrder, AuthUser, OrderStatus } from '@/types/api';

interface RestaurantDashboardProps {
  user: AuthUser;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function RestaurantDashboard({
  user,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: RestaurantDashboardProps) {
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const loadOrders = useCallback(async () => {
    try {
      const res = await api.listMyOrders(50);
      setOrders(res.orders);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? err.message : 'Failed to load restaurant orders.',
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

  async function transition(orderId: string, status: OrderStatus) {
    setBusyId(orderId);
    setNotice(null);
    try {
      const updated = await api.updateOrderStatus(
        orderId,
        status,
        status === 'CANCELLED' ? 'Cancelled by restaurant' : undefined,
      );
      setNotice({
        tone: 'ok',
        text:
          status === 'READY'
            ? `Order #${shortId(orderId)} marked READY — async dispatch worker enqueued!`
            : `Order #${shortId(orderId)} transitioned to ${updated.status}.`,
      });
      await loadOrders();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Transition failed.',
      });
    } finally {
      setBusyId(null);
    }
  }

  const placed = orders.filter((o) => o.status === 'PLACED').length;
  const prep = orders.filter((o) => o.status === 'ACCEPTED').length;
  const ready = orders.filter((o) => o.status === 'READY').length;
  const done = orders.filter((o) => o.status === 'DELIVERED').length;

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-100 flex flex-col">
      <RoleShellHeader
        user={user}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={onSwitchEvalActor}
        onSignOut={onSignOut}
        rightSlot={
          <Button size="xs" variant="outline" onClick={() => void loadOrders()}>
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

      <main className="flex-1 max-w-5xl w-full mx-auto p-4 space-y-4">
        {/* Compact Kitchen KPIs */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {[
            { label: 'Incoming (Placed)', value: placed, tone: 'text-zinc-200' },
            { label: 'Preparing (Accepted)', value: prep, tone: 'text-blue-400' },
            { label: 'Ready / Dispatching', value: ready, tone: 'text-amber-400' },
            { label: 'Delivered', value: done, tone: 'text-emerald-400' },
          ].map((k) => (
            <div key={k.label} className="rounded-lg border border-[#27272A] bg-[#18181B] p-3">
              <div className="text-[10px] uppercase tracking-wider text-zinc-500">{k.label}</div>
              <div className={cn('font-mono-tabular text-xl font-semibold mt-1', k.tone)}>{k.value}</div>
            </div>
          ))}
        </div>

        {/* Orders List (Strictly scoped to authenticated restaurant) */}
        <section className="rounded-lg border border-[#27272A] bg-[#18181B] overflow-hidden">
          <div className="px-4 py-3 border-b border-[#27272A] flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200 flex items-center gap-1.5">
              <ChefHat className="h-4 w-4 text-amber-400" /> Kitchen Order Queue
            </h2>
            <span className="text-[10px] text-zinc-500 font-mono-tabular">
              Ownership-scoped · GET /api/orders
            </span>
          </div>

          {loading ? (
            <div className="p-8 text-center text-xs text-zinc-500">Loading orders…</div>
          ) : orders.length === 0 ? (
            <div className="p-8 text-center text-xs text-zinc-500">
              No orders assigned to this restaurant yet. Switch to Customer to place one!
            </div>
          ) : (
            <div className="divide-y divide-[#27272A]">
              {orders.map((order) => {
                const st = statusColorClasses(order.status);
                const isPaid = order.payment_status === 'SUCCEEDED';
                const canAccept = order.status === 'PLACED';
                const canReady = order.status === 'ACCEPTED';
                const canCancel = ['PLACED', 'ACCEPTED', 'READY'].includes(order.status);

                return (
                  <div
                    key={order.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex items-center flex-wrap gap-2">
                        <span className="font-mono-tabular text-xs font-semibold text-zinc-100">
                          #{shortId(order.id)}
                        </span>
                        <span className={cn('text-[10px] px-1.5 py-0.5 rounded border uppercase', st.bg, st.text, st.border)}>
                          {order.status}
                        </span>
                        <Badge variant={isPaid ? 'emerald' : 'amber'}>
                          PAY {order.payment_status}
                        </Badge>
                        <Badge variant="neutral">
                          DISPATCH {order.dispatch_status}
                        </Badge>
                      </div>

                      <div className="text-[11px] text-zinc-400 flex items-center flex-wrap gap-3 font-mono-tabular">
                        <span>
                          {order.currency} {order.total.toFixed(2)}
                        </span>
                        <span>Updated {formatAge(order.updated_at)}</span>
                        {order.assigned_rider_id && (
                          <span className="inline-flex items-center gap-1 text-blue-400">
                            <Bike className="h-3 w-3" /> Rider {shortId(order.assigned_rider_id, 6)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                      {canAccept && (
                        <Button
                          size="xs"
                          variant={isPaid ? 'emerald' : 'outline'}
                          disabled={busyId === order.id}
                          title={
                            isPaid
                              ? 'Accept paid order'
                              : 'Unpaid order — backend enforces 409 UNPAID_ORDER rejection'
                          }
                          onClick={() => void transition(order.id, 'ACCEPTED')}
                        >
                          <CheckCircle2 className="h-3 w-3" />
                          {isPaid ? 'Accept Order' : 'Accept (Unpaid)'}
                        </Button>
                      )}

                      {canReady && (
                        <Button
                          size="xs"
                          variant="amber"
                          disabled={busyId === order.id}
                          onClick={() => void transition(order.id, 'READY')}
                        >
                          <ChefHat className="h-3 w-3" /> Mark READY
                        </Button>
                      )}

                      {canCancel && (
                        <Button
                          size="xs"
                          variant="danger"
                          disabled={busyId === order.id}
                          onClick={() => void transition(order.id, 'CANCELLED')}
                        >
                          <XCircle className="h-3 w-3" /> Cancel
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
