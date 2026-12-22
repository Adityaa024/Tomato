import {
  Activity,
  Bot,
  CreditCard,
  Gauge,
  LogOut,
  Play,
  Square,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn, formatEta } from '@/lib/utils';
import type {
  AdminOrder,
  LiveMetricsSnapshot,
  SimStatus,
  StreamConnectionState,
} from '@/types/api';

interface TopControlBarProps {
  connectionState: StreamConnectionState;
  metrics: LiveMetricsSnapshot | null;
  orders: AdminOrder[];
  avgEtaSeconds: number | null;
  totalRiderCapacity: number;
  simStatus: SimStatus | null;
  selectedOrder: AdminOrder | null;
  busyAction: string | null;
  onSpawnActors: () => void;
  onFirePayment: () => void;
  onToggleSim: () => void;
  onOpenOps: () => void;
  onOpenAi: () => void;
  onSignOut: () => void;
}

function StatusDot({ state }: { state: StreamConnectionState }) {
  const color =
    state === 'live'
      ? 'bg-emerald-400'
      : state === 'connecting' || state === 'reconnecting'
        ? 'bg-amber-400'
        : 'bg-red-400';
  const label =
    state === 'live'
      ? 'Live'
      : state === 'connecting'
        ? 'Connecting'
        : state === 'reconnecting'
          ? 'Reconnecting'
          : 'Disconnected';
  const textColor =
    state === 'live'
      ? 'text-emerald-400'
      : state === 'connecting' || state === 'reconnecting'
        ? 'text-amber-400'
        : 'text-red-400';

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded border border-[#27272A] bg-[#09090B] px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider',
        textColor,
      )}
      aria-live="polite"
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', color)} />
      {label}
    </span>
  );
}

function KpiItem({
  label,
  value,
  tone = 'default',
}: {
  label: string;
  value: string;
  tone?: 'default' | 'emerald' | 'amber' | 'blue' | 'red';
}) {
  const valClass =
    tone === 'emerald'
      ? 'text-emerald-400'
      : tone === 'amber'
        ? 'text-amber-400'
        : tone === 'blue'
          ? 'text-blue-400'
          : tone === 'red'
            ? 'text-red-400'
            : 'text-zinc-100';
  return (
    <div className="flex flex-col px-2.5 border-l border-[#27272A] first:border-l-0 min-w-0">
      <span className="text-[9px] uppercase tracking-wider text-zinc-500 whitespace-nowrap">
        {label}
      </span>
      <span className={cn('font-mono-tabular text-xs font-semibold leading-tight', valClass)}>
        {value}
      </span>
    </div>
  );
}

export function TopControlBar({
  connectionState,
  metrics,
  orders,
  avgEtaSeconds,
  totalRiderCapacity,
  simStatus,
  selectedOrder,
  busyAction,
  onSpawnActors,
  onFirePayment,
  onToggleSim,
  onOpenOps,
  onOpenAi,
  onSignOut,
}: TopControlBarProps) {
  const activeOrders = metrics
    ? (metrics.ordersByStatus.PLACED ?? 0) +
      (metrics.ordersByStatus.ACCEPTED ?? 0) +
      (metrics.ordersByStatus.READY ?? 0) +
      (metrics.ordersByStatus.PICKED_UP ?? 0)
    : orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length;

  const onlineRiders = metrics?.ridersOnline ?? 0;
  const totalRiders = metrics?.ridersTotal ?? 0;
  const usedSlots = (metrics?.activeCapacityTotal ?? 0) + (metrics?.reservedCapacityTotal ?? 0);
  const utilPct =
    totalRiderCapacity > 0 ? Math.min(100, Math.round((usedSlots / totalRiderCapacity) * 100)) : 0;
  const pendingOffers = metrics?.pendingOffers ?? 0;
  const violations = metrics
    ? metrics.invariants.doubleAssignments +
      metrics.invariants.capacityViolations +
      metrics.invariants.duplicatePendingOffers +
      metrics.invariants.reservedCounterDrifts +
      metrics.invariants.activeCounterDrifts
    : 0;

  const canPaySelected = Boolean(selectedOrder && selectedOrder.payment_status === 'PENDING');
  const simRunning = Boolean(simStatus?.running);

  return (
    <header className="h-auto min-h-[52px] w-full shrink-0 border-b border-[#27272A] bg-[#18181B] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 z-20">
      {/* Left: Brand + Connection */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="flex items-center gap-2">
          <div className="h-7 w-7 rounded-md bg-[#09090B] border border-[#27272A] flex items-center justify-center">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="9" stroke="#10B981" strokeWidth="1.75" strokeDasharray="4 2.5" />
              <circle cx="12" cy="12" r="3.5" fill="#10B981" />
            </svg>
          </div>
          <div className="leading-none">
            <div className="text-xs font-semibold tracking-tight text-zinc-100">Tomato Live</div>
            <div className="text-[9px] text-zinc-500 uppercase tracking-wider mt-0.5">
              Dispatch Control
            </div>
          </div>
        </div>
        <StatusDot state={connectionState} />
        {violations > 0 && (
          <span className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/15 px-1.5 py-0.5 text-[10px] font-mono-tabular font-semibold text-red-300">
            <Activity className="h-3 w-3" /> {violations} DRIFT
          </span>
        )}
      </div>

      {/* Center: Live Authoritative KPIs */}
      <div className="hidden lg:flex items-center rounded-md border border-[#27272A] bg-[#09090B] py-1 px-1">
        <KpiItem label="Active Orders" value={String(activeOrders)} tone="blue" />
        <KpiItem
          label="Online Riders"
          value={`${onlineRiders}/${totalRiders}`}
          tone={onlineRiders > 0 ? 'emerald' : 'default'}
        />
        <KpiItem label="Avg ETA" value={formatEta(avgEtaSeconds)} />
        <KpiItem
          label="Capacity Util"
          value={`${utilPct}%`}
          tone={utilPct >= 85 ? 'amber' : 'default'}
        />
        <KpiItem
          label="Pending Offers"
          value={String(pendingOffers)}
          tone={pendingOffers > 0 ? 'amber' : 'default'}
        />
      </div>

      {/* Right: Functional Demo Controls + Panels */}
      <div className="flex items-center gap-1.5 flex-wrap">
        <Button
          size="xs"
          variant="outline"
          disabled={busyAction !== null}
          onClick={onSpawnActors}
          title="POST /api/eval/actors — provision 5 riders, 2 restaurants, 5 customers"
        >
          <Users className="h-3 w-3 text-zinc-400" />
          <span className="hidden sm:inline">{busyAction === 'spawn' ? 'Spawning…' : 'Spawn Actors'}</span>
        </Button>

        <Button
          size="xs"
          variant={canPaySelected ? 'emerald' : 'outline'}
          disabled={busyAction !== null || !canPaySelected}
          onClick={onFirePayment}
          title={
            canPaySelected
              ? 'POST /api/admin/demo/pay — sign & verify HMAC-SHA256 webhook server-side'
              : 'Select an unpaid (PENDING) order to fire a signed payment webhook'
          }
        >
          <CreditCard className="h-3 w-3" />
          <span className="hidden sm:inline">{busyAction === 'pay' ? 'Signing…' : 'Pay Webhook'}</span>
        </Button>

        <Button
          size="xs"
          variant={simRunning ? 'danger' : 'amber'}
          disabled={busyAction !== null}
          onClick={onToggleSim}
          title="Start or stop bounded live simulator driving real HTTP endpoints"
        >
          {simRunning ? <Square className="h-3 w-3 fill-current" /> : <Play className="h-3 w-3 fill-current" />}
          <span className="hidden sm:inline">
            {busyAction === 'sim'
              ? 'Updating…'
              : simRunning
                ? `Stop Sim (${simStatus?.stats.ordersDelivered ?? 0}/${simStatus?.config?.orders ?? 0})`
                : 'Start Sim'}
          </span>
        </Button>

        <div className="h-4 w-px bg-[#27272A] mx-0.5 hidden sm:block" />

        <Button size="xs" variant="outline" onClick={onOpenOps} title="Operational metrics, surge zones & batches">
          <Gauge className="h-3 w-3 text-zinc-400" />
          <span className="hidden md:inline">Ops</span>
        </Button>

        <Button size="xs" variant="outline" onClick={onOpenAi} title="Grounded AI Support Inspector">
          <Bot className="h-3 w-3 text-emerald-400" />
          <span className="hidden md:inline">AI Support</span>
        </Button>

        <Button size="icon" variant="ghost" onClick={onSignOut} aria-label="Sign out" title="Sign out">
          <LogOut className="h-3.5 w-3.5" />
        </Button>
      </div>
    </header>
  );
}
