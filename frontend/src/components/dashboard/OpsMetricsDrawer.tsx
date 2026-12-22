import {
  Activity,
  Database,
  Flame,
  Gauge,
  Layers,
  Server,
  ShieldCheck,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, formatMs, shortId } from '@/lib/utils';
import type { ActiveBatch, LiveMetricsSnapshot, SimStatus, SurgeZone } from '@/types/api';

interface OpsMetricsDrawerProps {
  open: boolean;
  metrics: LiveMetricsSnapshot | null;
  surgeZones: SurgeZone[];
  activeBatches: ActiveBatch[];
  simStatus: SimStatus | null;
  lastSyncedAt: string | null;
  onClose: () => void;
}

export function OpsMetricsDrawer({
  open,
  metrics,
  surgeZones,
  activeBatches,
  simStatus,
  lastSyncedAt,
  onClose,
}: OpsMetricsDrawerProps) {
  if (!open) return null;

  const inv = metrics?.invariants;
  const totalViolations = inv
    ? inv.doubleAssignments +
      inv.capacityViolations +
      inv.duplicatePendingOffers +
      inv.reservedCounterDrifts +
      inv.activeCounterDrifts
    : 0;

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/50" onClick={onClose}>
      <aside
        className="w-full max-w-md h-full bg-[#18181B] border-l border-[#27272A] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Operational Metrics Inspector"
      >
        <div className="px-4 py-3 border-b border-[#27272A] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Gauge className="h-4 w-4 text-zinc-300" />
            <div>
              <h2 className="text-xs font-semibold text-zinc-100">Operational Metrics &amp; Bonuses</h2>
              <p className="text-[10px] text-zinc-500 font-mono-tabular">
                {lastSyncedAt ? `Synced ${new Date(lastSyncedAt).toLocaleTimeString()}` : 'Waiting for snapshot…'}
              </p>
            </div>
          </div>
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close Ops Inspector">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-4">
          {/* Dependencies */}
          <section className="space-y-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
              <Server className="h-3 w-3" /> Dependency Health
            </h3>
            <div className="grid grid-cols-3 gap-1.5">
              {[
                { label: 'PostgreSQL', ok: metrics?.dependencies.postgres },
                { label: 'Valkey GEO', ok: metrics?.dependencies.valkey },
                { label: 'pg-boss Worker', ok: metrics?.dependencies.worker },
              ].map((d) => (
                <div key={d.label} className="rounded border border-[#27272A] bg-[#09090B] p-2 text-center">
                  <div className="text-[9px] text-zinc-500 uppercase">{d.label}</div>
                  <div className={cn('text-[11px] font-mono-tabular font-semibold mt-0.5', d.ok ? 'text-emerald-400' : 'text-red-400')}>
                    {d.ok ? 'UP' : 'DOWN'}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Dispatch Latency & Counters */}
          <section className="space-y-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
              <Activity className="h-3 w-3" /> Dispatch Latency (Last {metrics?.dispatchLatencyMs.samples ?? 0})
            </h3>
            <div className="grid grid-cols-3 gap-1.5 text-center">
              {[
                { label: 'p50', val: formatMs(metrics?.dispatchLatencyMs.p50) },
                { label: 'p95', val: formatMs(metrics?.dispatchLatencyMs.p95) },
                { label: 'p99', val: formatMs(metrics?.dispatchLatencyMs.p99) },
              ].map((p) => (
                <div key={p.label} className="rounded border border-[#27272A] bg-[#09090B] p-2">
                  <div className="text-[9px] text-zinc-500 uppercase">{p.label}</div>
                  <div className="font-mono-tabular text-xs font-semibold text-zinc-100 mt-0.5">{p.val}</div>
                </div>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-[10px]">
              <div className="rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 flex justify-between">
                <span className="text-zinc-500">Active assignments</span>
                <span className="font-mono-tabular text-zinc-100">{metrics?.activeAssignments ?? 0}</span>
              </div>
              <div className="rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 flex justify-between">
                <span className="text-zinc-500">Pending offers</span>
                <span className="font-mono-tabular text-amber-400">{metrics?.pendingOffers ?? 0}</span>
              </div>
              <div className="rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 flex justify-between">
                <span className="text-zinc-500">Expired offers</span>
                <span className="font-mono-tabular text-zinc-300">{metrics?.offersExpiredTotal ?? 0}</span>
              </div>
              <div className="rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 flex justify-between">
                <span className="text-zinc-500">SSE connections</span>
                <span className="font-mono-tabular text-emerald-400">{metrics?.sseActiveClients ?? 0}</span>
              </div>
            </div>
          </section>

          {/* SQL-Audited Invariants */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between">
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                <ShieldCheck className="h-3 w-3" /> SQL-Audited Invariants
              </h3>
              <Badge variant={totalViolations === 0 ? 'emerald' : 'red'}>
                {totalViolations === 0 ? 'ALL CLEAN' : `${totalViolations} VIOLATIONS`}
              </Badge>
            </div>
            <div className="rounded border border-[#27272A] bg-[#09090B] divide-y divide-[#27272A] text-[10px]">
              {[
                { label: 'Double assignments', val: inv?.doubleAssignments ?? 0 },
                { label: 'Capacity violations', val: inv?.capacityViolations ?? 0 },
                { label: 'Duplicate pending offers', val: inv?.duplicatePendingOffers ?? 0 },
                { label: 'Reserved counter drift', val: inv?.reservedCounterDrifts ?? 0 },
                { label: 'Active counter drift', val: inv?.activeCounterDrifts ?? 0 },
              ].map((row) => (
                <div key={row.label} className="px-2.5 py-1.5 flex items-center justify-between">
                  <span className="text-zinc-400">{row.label}</span>
                  <span className={cn('font-mono-tabular font-semibold', row.val === 0 ? 'text-emerald-400' : 'text-red-400')}>
                    {row.val}
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* Bonus B2: Surge Zones */}
          <section className="space-y-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
              <Flame className="h-3 w-3 text-amber-400" /> Surge Zones (Dispatch Priority Only)
            </h3>
            <p className="text-[9px] text-zinc-500">
              Customer order totals are never altered by zone surge multipliers.
            </p>
            {surgeZones.length === 0 ? (
              <div className="rounded border border-[#27272A] bg-[#09090B] p-3 text-[10px] text-zinc-500">
                No active surge zones reported.
              </div>
            ) : (
              <div className="space-y-1.5">
                {surgeZones.map((z) => (
                  <div key={z.zone_id} className="rounded border border-[#27272A] bg-[#09090B] p-2 text-[10px] flex items-center justify-between gap-2">
                    <div>
                      <div className="font-mono-tabular text-zinc-200 font-medium">{z.zone_id}</div>
                      <div className="text-zinc-500">
                        Waiting: {z.waiting_orders} · Online: {z.online_riders} · Free slots: {z.free_capacity_slots}
                      </div>
                    </div>
                    <Badge variant={z.surge_multiplier > 1.0 ? 'amber' : 'neutral'}>
                      <span className="font-mono-tabular">{z.surge_multiplier.toFixed(2)}×</span>
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Bonus B3: Active Batches */}
          <section className="space-y-1.5">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
              <Layers className="h-3 w-3 text-blue-400" /> Active Route Batches ({activeBatches.length})
            </h3>
            {activeBatches.length === 0 ? (
              <div className="rounded border border-[#27272A] bg-[#09090B] p-3 text-[10px] text-zinc-500">
                No active multi-order batches right now.
              </div>
            ) : (
              <div className="space-y-1.5">
                {activeBatches.map((b) => (
                  <div key={b.id} className="rounded border border-[#27272A] bg-[#09090B] p-2 text-[10px] space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-mono-tabular text-zinc-200 font-semibold">B-{shortId(b.id)}</span>
                      <Badge variant="blue">Detour {b.detour_ratio.toFixed(2)}×</Badge>
                    </div>
                    <div className="text-zinc-500 font-mono-tabular">
                      Rider {shortId(b.rider_id)} · {b.route_stops.length} stops
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {b.route_stops.map((s, idx) => (
                        <span
                          key={`${s.order_id}-${s.type}-${idx}`}
                          className="rounded border border-[#27272A] bg-[#18181B] px-1.5 py-0.5 text-[9px] font-mono-tabular text-zinc-300"
                        >
                          {idx + 1}. {s.type === 'PICKUP' ? 'P' : 'D'}:{shortId(s.order_id, 4)}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Demo Simulator Stats */}
          {simStatus && (
            <section className="space-y-1.5">
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                <Database className="h-3 w-3" /> Demo Simulator
              </h3>
              <div className="rounded border border-[#27272A] bg-[#09090B] p-2 text-[10px] font-mono-tabular space-y-1">
                <div className="flex justify-between">
                  <span className="text-zinc-500">State</span>
                  <span className={simStatus.running ? 'text-emerald-400' : 'text-zinc-400'}>
                    {simStatus.running ? 'RUNNING' : 'IDLE'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-zinc-500">Created / Paid / Delivered</span>
                  <span className="text-zinc-200">
                    {simStatus.stats.ordersCreated} / {simStatus.stats.ordersPaid} / {simStatus.stats.ordersDelivered}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-zinc-500">GPS pings / Errors</span>
                  <span className="text-zinc-200">
                    {simStatus.stats.locationPings} / {simStatus.stats.errors}
                  </span>
                </div>
              </div>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
