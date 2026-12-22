import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Clock,
  CreditCard,
  Layers,
  RefreshCw,
  Search,
  Timer,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  cn,
  estimateOrderEtaSeconds,
  formatCountdown,
  formatEta,
  ORDER_LIFECYCLE_STEPS,
  shortId,
  statusColorClasses,
} from '@/lib/utils';
import type { AdminOrder, AdminRider, OrderStatus } from '@/types/api';

type FilterTab = 'ALL' | 'DELAYED' | 'OFFERS' | OrderStatus;

interface OrderQueuePanelProps {
  orders: AdminOrder[];
  ridersById: Map<string, AdminRider>;
  selectedOrderId: string | null;
  nowMs: number;
  busyOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
  onOpenAiForOrder: (orderId: string) => void;
  onPayOrder: (orderId: string) => void;
  onReassignOrder: (orderId: string) => void;
}

const DELAYED_CODES = new Set([
  'RESTAURANT_DELAY',
  'NO_AVAILABLE_RIDER',
  'RIDER_ACCEPTANCE_TIMEOUT',
  'RIDER_OFFLINE',
  'DELIVERY_DELAY',
]);

export function OrderQueuePanel({
  orders,
  ridersById,
  selectedOrderId,
  nowMs,
  busyOrderId,
  onSelectOrder,
  onOpenAiForOrder,
  onPayOrder,
  onReassignOrder,
}: OrderQueuePanelProps) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<FilterTab>('ALL');

  const counts = useMemo(() => {
    let delayed = 0;
    let offers = 0;
    for (const o of orders) {
      if (DELAYED_CODES.has(o.delay_reason.code)) delayed += 1;
      if (o.pending_offer) offers += 1;
    }
    return { all: orders.length, delayed, offers };
  }, [orders]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orders.filter((o) => {
      if (q && !o.id.toLowerCase().includes(q) && !o.restaurant_name.toLowerCase().includes(q)) {
        return false;
      }
      if (tab === 'DELAYED') return DELAYED_CODES.has(o.delay_reason.code);
      if (tab === 'OFFERS') return o.pending_offer !== null;
      if (tab !== 'ALL') return o.status === tab;
      return true;
    });
  }, [orders, query, tab]);

  const tabs: Array<{ id: FilterTab; label: string; count?: number }> = [
    { id: 'ALL', label: 'All', count: counts.all },
    { id: 'OFFERS', label: 'Offers', count: counts.offers },
    { id: 'DELAYED', label: 'Delayed', count: counts.delayed },
    { id: 'READY', label: 'Ready' },
    { id: 'PICKED_UP', label: 'Transit' },
    { id: 'PLACED', label: 'Placed' },
    { id: 'DELIVERED', label: 'Done' },
    { id: 'CANCELLED', label: 'Cancelled' },
  ];

  return (
    <aside className="flex flex-col h-full bg-[#18181B] border-l border-[#27272A] min-h-0">
      {/* Header + Search */}
      <div className="p-2.5 border-b border-[#27272A] space-y-2 shrink-0">
        <div className="flex items-center justify-between">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-200">
            Order State Queue
          </h2>
          <span className="font-mono-tabular text-[10px] text-zinc-500">
            {filtered.length} shown
          </span>
        </div>

        <div className="relative">
          <Search className="h-3.5 w-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search order ID or restaurant…"
            aria-label="Search order ID or restaurant"
            className="w-full h-7 rounded-md border border-[#27272A] bg-[#09090B] pl-8 pr-2 text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
          />
        </div>

        {/* Filter Tabs */}
        <div className="flex items-center gap-1 overflow-x-auto pb-0.5 no-scrollbar">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={cn(
                'px-2 py-0.5 rounded text-[10px] font-medium whitespace-nowrap border transition-colors cursor-pointer',
                tab === t.id
                  ? 'bg-zinc-100 text-zinc-950 border-zinc-200'
                  : 'bg-[#09090B] text-zinc-400 border-[#27272A] hover:text-zinc-200 hover:border-zinc-600',
              )}
            >
              {t.label}
              {t.count !== undefined && (
                <span
                  className={cn(
                    'ml-1 font-mono-tabular',
                    tab === t.id ? 'text-zinc-700' : 'text-zinc-500',
                  )}
                >
                  {t.count}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Order List */}
      <div className="flex-1 overflow-y-auto divide-y divide-[#27272A]">
        {filtered.length === 0 ? (
          <div className="p-6 text-center text-xs text-zinc-500">
            No orders match the current filter.
          </div>
        ) : (
          filtered.map((order) => {
            const isSelected = order.id === selectedOrderId;
            const colors = statusColorClasses(order.status);
            const rider = order.assigned_rider_id
              ? ridersById.get(order.assigned_rider_id)
              : undefined;
            const etaSec = estimateOrderEtaSeconds(
              order.status,
              order.pickup,
              order.dropoff,
              rider?.location
                ? { lat: rider.location.lat, lng: rider.location.lng, isOnline: rider.is_online }
                : null,
            );
            const isDelayed = DELAYED_CODES.has(order.delay_reason.code);
            const countdownSec = order.pending_offer
              ? formatCountdown(order.pending_offer.expires_at, nowMs)
              : null;
            const stepIndex = ORDER_LIFECYCLE_STEPS.indexOf(order.status);

            return (
              <div
                key={order.id}
                role="button"
                tabIndex={0}
                onClick={() => onSelectOrder(order.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectOrder(order.id);
                  }
                }}
                className={cn(
                  'p-2.5 cursor-pointer transition-colors outline-none focus-visible:bg-zinc-800/80',
                  isSelected
                    ? 'bg-zinc-800/75 border-l-2 border-l-emerald-400 pl-[8px]'
                    : 'hover:bg-zinc-900/90',
                )}
              >
                {/* Row 1: ID + Status + Total */}
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono-tabular text-[11px] font-semibold text-zinc-100">
                      #{shortId(order.id)}
                    </span>
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[9px] font-medium border uppercase tracking-wide',
                        colors.bg,
                        colors.text,
                        colors.border,
                      )}
                    >
                      <span className={cn('h-1 w-1 rounded-full', colors.dot)} />
                      {order.status}
                    </span>
                  </div>
                  <span className="font-mono-tabular text-[11px] text-zinc-300 shrink-0">
                    {order.currency} {order.total.toFixed(0)}
                  </span>
                </div>

                {/* Row 2: Mini state machine bar */}
                {order.status !== 'CANCELLED' ? (
                  <div className="mt-1.5 grid grid-cols-5 gap-1" aria-label={`Lifecycle step ${stepIndex + 1} of 5`}>
                    {ORDER_LIFECYCLE_STEPS.map((step, i) => (
                      <div
                        key={step}
                        title={step}
                        className={cn(
                          'h-1 rounded-full transition-colors',
                          i <= stepIndex
                            ? order.status === 'DELIVERED'
                              ? 'bg-emerald-400'
                              : order.status === 'PICKED_UP'
                                ? 'bg-blue-400'
                                : order.status === 'READY'
                                  ? 'bg-amber-400'
                                  : 'bg-zinc-300'
                            : 'bg-zinc-800',
                        )}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="mt-1.5 h-1 rounded-full bg-red-500/40" />
                )}

                {/* Row 3: Restaurant + Meta */}
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-zinc-400">
                  <span className="truncate">{order.restaurant_name}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="inline-flex items-center gap-0.5 font-mono-tabular">
                      <Clock className="h-2.5 w-2.5 text-zinc-500" />
                      {formatEta(etaSec)}
                    </span>
                  </div>
                </div>

                {/* Row 4: Badges (Payment, Rider, Batch, Delay, Pending Offer Countdown) */}
                <div className="mt-1.5 flex items-center flex-wrap gap-1">
                  <Badge
                    variant={
                      order.payment_status === 'SUCCEEDED'
                        ? 'emerald'
                        : order.payment_status === 'FAILED'
                          ? 'red'
                          : 'amber'
                    }
                  >
                    PAY {order.payment_status}
                  </Badge>

                  {order.assigned_rider_id && (
                    <Badge variant={rider?.is_online === false ? 'red' : 'blue'}>
                      <span className="font-mono-tabular">R-{shortId(order.assigned_rider_id, 5)}</span>
                    </Badge>
                  )}

                  {order.batch_id && (
                    <Badge variant="neutral">
                      <Layers className="h-2.5 w-2.5 text-blue-400" />
                      B-{shortId(order.batch_id, 4)}
                    </Badge>
                  )}

                  {order.surge_multiplier > 1.0 && (
                    <Badge variant="amber">
                      <span className="font-mono-tabular">{order.surge_multiplier.toFixed(2)}×</span>
                    </Badge>
                  )}

                  {order.pending_offer && countdownSec !== null && (
                    <Badge variant={countdownSec <= 5 ? 'red' : 'amber'}>
                      <Timer className="h-2.5 w-2.5" />
                      <span className="font-mono-tabular">
                        {countdownSec > 0 ? `${countdownSec}s` : 'Expiring…'}
                      </span>
                    </Badge>
                  )}

                  {isDelayed && (
                    <Badge variant="red" title={order.delay_reason.evidence}>
                      <AlertTriangle className="h-2.5 w-2.5" />
                      {order.delay_reason.code.replace(/_/g, ' ')}
                    </Badge>
                  )}
                </div>

                {/* Row 5: Contextual quick actions (shown on selected order) */}
                {isSelected && (
                  <div
                    className="mt-2 pt-2 border-t border-[#27272A] flex items-center gap-1.5 flex-wrap"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenAiForOrder(order.id)}
                    >
                      <Bot className="h-3 w-3 text-emerald-400" />
                      Ask AI
                    </Button>

                    {order.payment_status === 'PENDING' && order.status !== 'CANCELLED' && (
                      <Button
                        size="xs"
                        variant="emerald"
                        disabled={busyOrderId === order.id}
                        onClick={() => onPayOrder(order.id)}
                      >
                        <CreditCard className="h-3 w-3" />
                        Sign & Pay
                      </Button>
                    )}

                    {order.status === 'READY' && (
                      <Button
                        size="xs"
                        variant="amber"
                        disabled={busyOrderId === order.id}
                        onClick={() => onReassignOrder(order.id)}
                      >
                        <RefreshCw className="h-3 w-3" />
                        Reassign
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
