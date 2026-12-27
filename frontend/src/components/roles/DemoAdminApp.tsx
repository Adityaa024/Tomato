import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bike,
  Clock,
  Layers,
  LayoutDashboard,
  Map as MapIcon,
  RefreshCw,
  ShieldCheck,
  ShoppingBag,
  TrendingUp,
} from 'lucide-react';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DeliveryMap } from '@/components/shared/DeliveryMap';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
  friendlyDispatch,
  friendlyPayment,
  friendlyRelativeTime,
  friendlyStatus,
  statusBadgeVariant,
} from '@/lib/labels';
import { cn } from '@/lib/utils';
import type {
  AdminRider,
  AuthUser,
  DemandHeatmapResponse,
  DemoAdminIncidentItem,
  DemoAdminOrderItem,
  DemoAdminRiderItem,
  DemoAdminSnapshot,
} from '@/types/api';

type DemoTab = 'overview' | 'map' | 'orders' | 'riders' | 'alerts';

interface DemoAdminAppProps {
  user: AuthUser;
  dark: boolean;
  onToggleTheme: () => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

function formatZoneLabel(zoneId: string): string {
  const m = zoneId.match(/^z_(-?\d+\.\d+)_(-?\d+\.\d+)$/);
  return m ? `Zone ${m[1]}, ${m[2]}` : zoneId;
}

export function DemoAdminApp({
  user,
  dark,
  onToggleTheme,
  onAuthExpired,
  onSignOut,
}: DemoAdminAppProps) {
  const [tab, setTab] = useState<DemoTab>('overview');
  const [snapshot, setSnapshot] = useState<DemoAdminSnapshot | null>(null);
  const [orders, setOrders] = useState<DemoAdminOrderItem[]>([]);
  const [riders, setRiders] = useState<DemoAdminRiderItem[]>([]);
  const [heatmap, setHeatmap] = useState<DemandHeatmapResponse | null>(null);
  const [alerts, setAlerts] = useState<{
    summary: { open: number; critical: number; needs_attention: number; resolved: number };
    incidents: DemoAdminIncidentItem[];
  } | null>(null);
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [orderSearch, setOrderSearch] = useState('');
  const [orderStatusFilter, setOrderStatusFilter] = useState<'all' | 'active' | 'delivered' | 'cancelled'>('all');
  const [riderSearch, setRiderSearch] = useState('');
  const [riderStatusFilter, setRiderStatusFilter] = useState<'all' | 'online' | 'offline'>('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      try {
        const [snap, ordRes, ridRes, hm, incRes] = await Promise.all([
          api.getDemoAdminSnapshot(),
          api.getDemoAdminOrders(100),
          api.getDemoAdminRiders(250),
          api.getDemoAdminHeatmap().catch(() => null),
          api.getDemoAdminIncidents(50),
        ]);
        setSnapshot(snap);
        setOrders(ordRes.orders);
        setRiders(ridRes.riders);
        if (hm) setHeatmap(hm);
        setAlerts({ summary: incRes.summary, incidents: incRes.incidents });
        setError(null);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onAuthExpired();
          return;
        }
        setError('Could not refresh sanitized operations data right now.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onAuthExpired],
  );

  useEffect(() => {
    void loadAll(false);
    const id = window.setInterval(() => void loadAll(true), 10_000);
    return () => window.clearInterval(id);
  }, [loadAll]);

  const byStatus = snapshot?.metrics?.ordersByStatus ?? {};
  const activeOrdersCount =
    (byStatus.PLACED ?? 0) + (byStatus.ACCEPTED ?? 0) + (byStatus.READY ?? 0) + (byStatus.PICKED_UP ?? 0);
  const onlineRidersCount = snapshot?.metrics?.ridersOnline ?? 0;
  const totalRidersCount = snapshot?.metrics?.ridersTotal ?? 0;
  const pendingOffersCount = snapshot?.metrics?.pendingOffers ?? 0;
  const deliveredCount = byStatus.DELIVERED ?? 0;
  const invariants = snapshot?.metrics?.invariants;

  const mapRiders = useMemo<AdminRider[]>(
    () =>
      riders
        .filter((r) => r.lat !== null && r.lng !== null)
        .map((r) => ({
          id: r.id,
          user_id: r.id,
          name: r.partner_ref,
          capacity: r.capacity,
          active_count: r.active_count,
          reserved_count: r.reserved_count,
          free_slots: Math.max(0, r.capacity - r.active_count - r.reserved_count),
          is_online: r.is_online,
          last_ping_age_seconds: r.age_seconds,
          location: { lat: r.lat!, lng: r.lng! },
          last_seen_at: null,
        })),
    [riders],
  );

  const navItems: NavItem[] = [
    { id: 'overview', label: 'Overview', Icon: LayoutDashboard },
    { id: 'map', label: 'Live Map', Icon: MapIcon },
    { id: 'orders', label: 'Orders', Icon: ShoppingBag, badge: orders.length },
    { id: 'riders', label: 'Riders', Icon: Bike, badge: onlineRidersCount },
    { id: 'alerts', label: 'Alerts', Icon: AlertTriangle, badge: alerts?.summary.open ?? 0 },
  ];

  const pageTitle: Record<DemoTab, string> = {
    overview: 'Overview',
    map: 'Live Map',
    orders: 'Orders',
    riders: 'Riders',
    alerts: 'Alerts',
  };

  const fleetCounts = useMemo(() => {
    let available = 0;
    let delivering = 0;
    let offering = 0;
    let offline = 0;
    for (const r of riders) {
      if (!r.is_online) offline += 1;
      else if (r.active_count > 0) delivering += 1;
      else if (r.reserved_count > 0) offering += 1;
      else available += 1;
    }
    return { available, delivering, offering, offline };
  }, [riders]);

  const filteredOrders = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    return orders.filter((o) => {
      if (orderStatusFilter === 'active' && (o.status === 'DELIVERED' || o.status === 'CANCELLED')) return false;
      if (orderStatusFilter === 'delivered' && o.status !== 'DELIVERED') return false;
      if (orderStatusFilter === 'cancelled' && o.status !== 'CANCELLED') return false;
      if (q && !o.order_ref.toLowerCase().includes(q) && !o.restaurant_name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [orders, orderSearch, orderStatusFilter]);

  const filteredRiders = useMemo(() => {
    const q = riderSearch.trim().toLowerCase();
    return riders.filter((r) => {
      if (riderStatusFilter === 'online' && !r.is_online) return false;
      if (riderStatusFilter === 'offline' && r.is_online) return false;
      if (q && !r.partner_ref.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [riders, riderSearch, riderStatusFilter]);

  return (
    <AppShell
      user={{ ...user, name: 'Demo Viewer', role: 'demo_admin' }}
      roleTitle="ADMIN DEMO · READ-ONLY"
      pageTitle={pageTitle[tab]}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => setTab(id as DemoTab)}
      liveState={error ? 'reconnecting' : loading ? 'connecting' : 'live'}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={null}
      onSwitchEvalActor={() => {}}
      onSignOut={onSignOut}
      fullBleed={tab === 'map'}
      headerRight={
        <div className="flex items-center gap-2">
          <a
            href="/docs"
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-[#E23744] hover:underline px-2"
          >
            API Docs
          </a>
          <Button size="sm" variant="outline" disabled={refreshing} onClick={() => void loadAll(false)}>
            <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            Refresh
          </Button>
        </div>
      }
      subHeader={
        <div className="bg-amber-50 dark:bg-amber-500/10 border-b border-amber-200 dark:border-amber-500/30 px-4 lg:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 text-amber-800 dark:text-amber-200 font-medium">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
            Read-Only Admin Demo — Live sanitized operational metrics (15-min session). Customer PII and mutating admin actions are blocked server-side.
          </span>
          <span className="text-amber-700 dark:text-amber-300">Auto-refreshes every 10s</span>
        </div>
      }
    >
      {error && (
        <div className="surface-card p-3 mb-4 text-xs text-red-600 dark:text-red-400 border-red-200 dark:border-red-500/30">
          {error}
        </div>
      )}

      {tab === 'overview' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            {[
              { label: 'Active Orders', val: activeOrdersCount, sub: 'In progress' },
              { label: 'Online Partners', val: `${onlineRidersCount}/${totalRidersCount}`, sub: 'Sharing GPS' },
              { label: 'Pending Offers', val: pendingOffersCount, sub: 'Awaiting accept' },
              { label: 'Delivered', val: deliveredCount, sub: 'Completed total' },
              { label: 'Active Batches', val: snapshot?.active_batches.length ?? 0, sub: '2-order routes' },
            ].map((k, idx) => (
              <div key={k.label} className={cn('surface-card p-4 space-y-1', idx === 4 && 'col-span-2 lg:col-span-1')}>
                <p className="text-xs text-gray-500 dark:text-gray-400">{k.label}</p>
                <p className="text-2xl font-bold font-tabular text-gray-900 dark:text-white">
                  {loading && !snapshot ? '—' : k.val}
                </p>
                <p className="text-[11px] text-gray-400">{loading && !snapshot ? 'Loading…' : k.sub}</p>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="surface-card p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold flex items-center gap-2">
                  <Bike className="h-4 w-4 text-[#E23744]" /> Fleet Availability (latest {riders.length} of {totalRidersCount})
                </h2>
                <Button size="xs" variant="outline" onClick={() => setTab('map')}>
                  Open Live Map
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Available</span><span className="font-semibold font-tabular text-emerald-600">{fleetCounts.available}</span></div>
                <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Delivering</span><span className="font-semibold font-tabular text-blue-600">{fleetCounts.delivering}</span></div>
                <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Pending Offer</span><span className="font-semibold font-tabular text-amber-600">{fleetCounts.offering}</span></div>
                <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Offline</span><span className="font-semibold font-tabular text-red-500">{fleetCounts.offline}</span></div>
              </div>
            </div>

            <div className="surface-card p-4 space-y-3">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-600" /> Live Dispatch Invariants
              </h2>
              {invariants ? (
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Double Assignments</span><span className="font-semibold font-tabular">{invariants.doubleAssignments}</span></div>
                  <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Capacity Violations</span><span className="font-semibold font-tabular">{invariants.capacityViolations}</span></div>
                  <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Reserved Drifts</span><span className="font-semibold font-tabular">{invariants.reservedCounterDrifts}</span></div>
                  <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 flex justify-between"><span>Active Drifts</span><span className="font-semibold font-tabular">{invariants.activeCounterDrifts}</span></div>
                </div>
              ) : (
                <p className="text-xs text-gray-500">Loading invariants…</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="surface-card p-4 space-y-3">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-[#E23744]" /> Surge Zones
              </h2>
              {(snapshot?.surge_zones ?? []).length === 0 ? (
                <p className="text-xs text-gray-500">No active surge zones yet.</p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {(snapshot?.surge_zones ?? []).slice(0, 12).map((z) => (
                    <div key={z.zone_id} className="flex items-center justify-between text-xs py-1.5 border-b border-[var(--border-color)] last:border-0">
                      <div>
                        <p className="font-medium text-gray-900 dark:text-white">{formatZoneLabel(z.zone_id)}</p>
                        <p className="text-[11px] text-gray-500">{z.waiting_orders} waiting · {z.online_riders} online · {z.free_capacity_slots} free slots</p>
                      </div>
                      <Badge variant={z.surge_multiplier >= 1.5 ? 'red' : z.surge_multiplier > 1.05 ? 'amber' : 'emerald'}>
                        {z.surge_multiplier.toFixed(2)}×
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="surface-card p-4 space-y-3">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <Layers className="h-4 w-4 text-blue-600" /> Active Batches
              </h2>
              {(snapshot?.active_batches ?? []).length === 0 ? (
                <p className="text-xs text-gray-500">No active 2-order batches right now.</p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {(snapshot?.active_batches ?? []).map((b) => (
                    <div key={b.id} className="flex items-center justify-between text-xs py-1.5 border-b border-[var(--border-color)] last:border-0">
                      <div>
                        <p className="font-medium">{b.partner_ref}</p>
                        <p className="text-[11px] text-gray-500">
                          {b.stop_count === 1 ? '1 stop' : `${b.stop_count} stops`} · Detour {b.detour_ratio.toFixed(2)}×
                        </p>
                      </div>
                      <Badge variant="blue">{b.state}</Badge>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'map' && (
        <div className="flex flex-col h-[calc(100vh-11rem)] w-full">
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-surface)] border-b border-[var(--border-color)] px-4 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-gray-900 dark:text-white">{onlineRidersCount} online</span>
              <span className="text-gray-400">·</span>
              <span className="text-gray-600 dark:text-gray-300">Coarse coordinates (~100m)</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(heatmap?.zones ?? []).length === 0 ? (
                <span className="text-[11px] text-gray-500 dark:text-gray-400 px-2 py-1 rounded-md border border-[var(--border-color)] bg-[var(--bg-muted)]">
                  No active demand zones
                </span>
              ) : (
                <Button size="xs" variant={showHeatmap ? 'default' : 'outline'} onClick={() => setShowHeatmap((v) => !v)}>
                  {showHeatmap ? 'Hide Heatmap' : 'Show Heatmap'}
                </Button>
              )}
            </div>
          </div>
          <div className="relative flex-1 min-h-0 w-full">
            <DeliveryMap
              dark={dark}
              className="h-full w-full"
              riders={mapRiders}
              restaurants={(snapshot?.restaurants ?? []).map((r) => ({ id: r.id, name: r.name, lat: r.lat, lng: r.lng, zone_id: r.zone_id }))}
              demandZones={heatmap?.zones ?? []}
              showHeatmap={showHeatmap}
            />
          </div>
        </div>
      )}

      {tab === 'orders' && (
        <div className="surface-card overflow-hidden">
          <div className="p-3 border-b border-[var(--border-color)] flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
            <span>Showing {filteredOrders.length} of {orders.length} sanitized orders (no customer PII, addresses, or notes)</span>
            <span className="inline-flex items-center gap-1"><Clock className="h-3.5 w-3.5" /> Read-only</span>
          </div>
          <div className="p-3 border-b border-[var(--border-color)] flex flex-wrap items-center gap-2">
            <input
              type="search"
              aria-label="Search orders by ID or kitchen"
              value={orderSearch}
              onChange={(e) => setOrderSearch(e.target.value)}
              placeholder="Search order # or kitchen…"
              className="h-8 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs min-w-[180px]"
            />
            {(['all', 'active', 'delivered', 'cancelled'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setOrderStatusFilter(f)}
                className={cn(
                  'rounded-full px-3 py-1 text-xs font-medium border cursor-pointer capitalize',
                  orderStatusFilter === f
                    ? 'bg-[#E23744] text-white border-[#E23744]'
                    : 'bg-[var(--bg-muted)] text-gray-700 dark:text-gray-200 border-[var(--border-color)]',
                )}
              >
                {f}
              </button>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--bg-muted)] text-gray-500 uppercase text-[11px]">
                <tr>
                  <th className="px-4 py-2.5">Order</th>
                  <th className="px-4 py-2.5">Kitchen</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Payment</th>
                  <th className="px-4 py-2.5">Dispatch</th>
                  <th className="px-4 py-2.5">Total</th>
                  <th className="px-4 py-2.5">Surge</th>
                  <th className="px-4 py-2.5">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-color)]">
                {filteredOrders.map((o) => (
                  <tr key={o.id}>
                    <td className="px-4 py-2.5 font-medium">{o.order_ref}</td>
                    <td className="px-4 py-2.5 text-gray-600 dark:text-gray-300">{o.restaurant_name}</td>
                    <td className="px-4 py-2.5"><Badge variant={statusBadgeVariant(o.status)}>{friendlyStatus(o.status)}</Badge></td>
                    <td className="px-4 py-2.5">{friendlyPayment(o.payment_status)}</td>
                    <td className="px-4 py-2.5 text-gray-600 dark:text-gray-300">{friendlyDispatch(o.dispatch_status)}</td>
                    <td className="px-4 py-2.5 font-tabular">{friendlyCurrency(o.total, o.currency)}</td>
                    <td className="px-4 py-2.5 font-tabular">{o.surge_multiplier.toFixed(2)}×</td>
                    <td className="px-4 py-2.5 text-gray-500">{friendlyRelativeTime(o.updated_at)}</td>
                  </tr>
                ))}
                {filteredOrders.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-gray-500">No matching orders found.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'riders' && (
        <div className="surface-card overflow-hidden">
          <div className="p-3 border-b border-[var(--border-color)] flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
            <span>
              <strong className="text-emerald-600 dark:text-emerald-400">{onlineRidersCount} online</strong> · Showing {filteredRiders.length} of latest {riders.length} ({totalRidersCount} total anonymized partners, read-only)
            </span>
          </div>
          <div className="p-3 border-b border-[var(--border-color)] flex flex-wrap items-center gap-2">
            <input
              type="search"
              aria-label="Search partners by ID"
              value={riderSearch}
              onChange={(e) => setRiderSearch(e.target.value)}
              placeholder="Search partner #…"
              className="h-8 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs min-w-[160px]"
            />
            {(['all', 'online', 'offline'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setRiderStatusFilter(f)}
                className={cn(
                  'rounded-full px-3 py-1 text-xs font-medium border cursor-pointer capitalize',
                  riderStatusFilter === f
                    ? 'bg-[#E23744] text-white border-[#E23744]'
                    : 'bg-[var(--bg-muted)] text-gray-700 dark:text-gray-200 border-[var(--border-color)]',
                )}
              >
                {f}
              </button>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--bg-muted)] text-gray-500 uppercase text-[11px]">
                <tr>
                  <th className="px-4 py-2.5">Partner</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Capacity</th>
                  <th className="px-4 py-2.5">Active</th>
                  <th className="px-4 py-2.5">Reserved</th>
                  <th className="px-4 py-2.5">Last Ping</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-color)]">
                {filteredRiders.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2.5 font-medium">{r.partner_ref}</td>
                    <td className="px-4 py-2.5">
                      <Badge variant={r.is_online ? 'emerald' : 'neutral'}>{r.is_online ? (r.accepting_offers ? 'Online' : 'Paused') : 'Offline'}</Badge>
                    </td>
                    <td className="px-4 py-2.5 font-tabular">{r.capacity}</td>
                    <td className="px-4 py-2.5 font-tabular">{r.active_count}</td>
                    <td className="px-4 py-2.5 font-tabular">{r.reserved_count}</td>
                    <td className="px-4 py-2.5 text-gray-500">{r.age_seconds !== null ? `${r.age_seconds}s ago` : '—'}</td>
                  </tr>
                ))}
                {filteredRiders.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-gray-500">No matching partners found.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'alerts' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { label: 'Open Alerts', val: alerts?.summary.open ?? 0 },
              { label: 'Critical', val: alerts?.summary.critical ?? 0 },
              { label: 'Needs Attention', val: alerts?.summary.needs_attention ?? 0 },
              { label: 'Resolved', val: alerts?.summary.resolved ?? 0 },
            ].map((k) => (
              <div key={k.label} className="surface-card p-4">
                <p className="text-xs text-gray-500">{k.label}</p>
                <p className="text-2xl font-bold font-tabular">{k.val}</p>
              </div>
            ))}
          </div>
          <div className="surface-card overflow-hidden">
            <div className="p-3 border-b border-[var(--border-color)] text-xs text-gray-500">
              Sanitized operational alerts (user reporter text &amp; admin mutation controls hidden in read-only demo)
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--bg-muted)] text-gray-500 uppercase text-[11px]">
                  <tr>
                    <th className="px-4 py-2.5">Category</th>
                    <th className="px-4 py-2.5">Order</th>
                    <th className="px-4 py-2.5">Severity</th>
                    <th className="px-4 py-2.5">Source</th>
                    <th className="px-4 py-2.5">State</th>
                    <th className="px-4 py-2.5">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-color)]">
                  {(alerts?.incidents ?? []).map((i) => (
                    <tr key={i.id}>
                      <td className="px-4 py-2.5 font-medium">{i.category.replaceAll('_', ' ')}</td>
                      <td className="px-4 py-2.5">{i.order_ref}</td>
                      <td className="px-4 py-2.5"><Badge variant={i.severity === 'CRITICAL' ? 'red' : i.severity === 'HIGH' ? 'amber' : 'neutral'}>{i.severity}</Badge></td>
                      <td className="px-4 py-2.5">{i.source === 'PROACTIVE_SYSTEM' ? 'System Observed' : 'User Reported'}</td>
                      <td className="px-4 py-2.5"><Badge variant="blue">{i.state}</Badge></td>
                      <td className="px-4 py-2.5 text-gray-500">{friendlyRelativeTime(i.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
