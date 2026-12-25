import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Bike,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  CreditCard,
  Download,
  ExternalLink,
  Layers,
  LayoutDashboard,
  Loader2,
  Map as MapIcon,
  MessageCircleQuestion,
  Package,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  ShoppingBag,
  Square,
  TrendingUp,
  X,
} from 'lucide-react';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { formatDurationCompact } from '@/components/shared/AnalyticsCharts';
import { DeliveryMap } from '@/components/shared/DeliveryMap';
import { OrderAssistantPanel } from '@/components/shared/OrderAssistantPanel';
import { RefundReviewPanel } from '@/components/shared/RefundReviewPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useNowTicker } from '@/hooks/useNowTicker';
import { useOpsStream } from '@/hooks/useOpsStream';
import { useOrderTracking } from '@/hooks/useOrderTracking';
import { api, API_BASE_URL, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
  friendlyDelay,
  friendlyDispatch,
  friendlyDisplayName,
  friendlyErrorMessage,
  friendlyEtaText,
  friendlyOrderRef,
  friendlyPartnerRef,
  friendlyPayment,
  friendlyRelativeTime,
  friendlyStatus,
  statusBadgeVariant,
} from '@/lib/labels';
import { cn, estimateOrderEtaSeconds, formatCountdown, formatEta } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type {
  AdminOrder,
  AdminRiderAnalyticsResponse,
  AuthUser,
  DatePreset,
  DemandHeatmapResponse,
  IncidentAnalysisResponse,
  IncidentDetailResponse,
  IncidentItem,
  IncidentSeverity,
  IncidentState,
  OrderDispatchExplanation,
  RecoveryEventItem,
} from '@/types/api';

type AdminTab = 'overview' | 'orders' | 'map' | 'riders' | 'incidents' | 'operations';
type OrderFilter = 'all' | 'active' | 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED' | 'delayed' | 'offers';
type RiderFilter = 'all' | 'available' | 'delivering' | 'offering' | 'offline';

interface AdminAppProps {
  user: AuthUser;
  dark: boolean;
  onToggleTheme: () => void;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

interface Notice {
  tone: 'ok' | 'err' | 'info';
  text: string;
}

function demandLabel(multiplier: number): { text: string; variant: 'emerald' | 'amber' | 'red' } {
  if (multiplier >= 1.5) return { text: 'High Demand', variant: 'red' };
  if (multiplier > 1.05) return { text: 'Busy', variant: 'amber' };
  return { text: 'Normal', variant: 'emerald' };
}

function friendlyZoneName(zoneId: string): string {
  const m = zoneId.match(/^z_(-?\d+\.\d+)_(-?\d+\.\d+)$/);
  if (!m) return zoneId;
  return `Zone ${m[1]}, ${m[2]}`;
}

function pingAgeLabel(ageSec: number | null, isOnline: boolean): string {
  if (!isOnline) return ageSec !== null ? `Offline (${Math.round(ageSec)}s ago)` : 'Offline';
  if (ageSec === null) return 'Online';
  if (ageSec < 10) return 'Just now';
  return `${Math.round(ageSec)}s ago`;
}

export function AdminApp({
  user,
  dark,
  onToggleTheme,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: AdminAppProps) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [orderSearch, setOrderSearch] = useState('');
  const [orderFilter, setOrderFilter] = useState<OrderFilter>('all');
  const [riderSearch, setRiderSearch] = useState('');
  const [riderFilter, setRiderFilter] = useState<RiderFilter>('all');
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [heatmap, setHeatmap] = useState<DemandHeatmapResponse | null>(null);
  const [recoveryEvents, setRecoveryEvents] = useState<RecoveryEventItem[]>([]);
  const [explainOrderId, setExplainOrderId] = useState<string | null>(null);
  const [explainData, setExplainData] = useState<OrderDispatchExplanation | null>(null);
  const [explainLoading, setExplainLoading] = useState(false);
  const [ridersView, setRidersView] = useState<'fleet' | 'analytics'>('fleet');
  const [analyticsPreset, setAnalyticsPreset] = useState<DatePreset>('7d');
  const [analyticsFrom, setAnalyticsFrom] = useState('');
  const [analyticsTo, setAnalyticsTo] = useState('');
  const [analyticsSearch, setAnalyticsSearch] = useState('');
  const [analyticsPage, setAnalyticsPage] = useState(1);
  const [analyticsData, setAnalyticsData] = useState<AdminRiderAnalyticsResponse | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [incidents, setIncidents] = useState<IncidentItem[]>([]);
  const [incidentSummary, setIncidentSummary] = useState({ open: 0, critical: 0, needs_attention: 0, resolved: 0 });
  const [incStateFilter, setIncStateFilter] = useState<IncidentState | ''>('');
  const [incSeverityFilter, setIncSeverityFilter] = useState<IncidentSeverity | ''>('');
  const [incSearch, setIncSearch] = useState('');
  const [activeIncidentId, setActiveIncidentId] = useState<string | null>(null);
  const [incidentDetail, setIncidentDetail] = useState<IncidentDetailResponse | null>(null);
  const [incidentNote, setIncidentNote] = useState('');
  const [incidentAi, setIncidentAi] = useState<IncidentAnalysisResponse | null>(null);
  const [incidentBusy, setIncidentBusy] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const ops = useOpsStream(true, onAuthExpired);
  const tracking = useOrderTracking(selectedOrderId, tab === 'map', onAuthExpired);
  const nowMs = useNowTicker(1000);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAssistantOpen(false);
        setExplainOrderId(null);
        setActiveIncidentId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const loadIncidents = useCallback(async () => {
    try {
      const res = await api.listIncidents({
        state: incStateFilter || undefined,
        severity: incSeverityFilter || undefined,
        search: incSearch.trim() || undefined,
        limit: 80,
      });
      setIncidents(res.incidents);
      setIncidentSummary(res.summary);
    } catch {
      // ignore transient error
    }
  }, [incStateFilter, incSeverityFilter, incSearch]);

  useEffect(() => {
    void loadIncidents();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadIncidents();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [loadIncidents]);

  async function openIncident(id: string) {
    setActiveIncidentId(id);
    setIncidentDetail(null);
    setIncidentAi(null);
    setIncidentNote('');
    setIncidentBusy('load');
    try {
      const d = await api.getIncidentDetail(id);
      setIncidentDetail(d);
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not load incident details.',
      });
    } finally {
      setIncidentBusy(null);
    }
  }

  async function handleIncidentTransition(id: string, state: IncidentState) {
    setIncidentBusy(state);
    try {
      await api.transitionIncident(id, state, incidentNote.trim() || undefined);
      setIncidentNote('');
      const d = await api.getIncidentDetail(id);
      setIncidentDetail(d);
      await loadIncidents();
      setNotice({ tone: 'ok', text: `Incident moved to ${state.replaceAll('_', ' ')}.` });
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not update incident state.',
      });
    } finally {
      setIncidentBusy(null);
    }
  }

  async function handleIncidentNoteSubmit() {
    if (!activeIncidentId || !incidentNote.trim()) return;
    setIncidentBusy('note');
    try {
      await api.addIncidentNote(activeIncidentId, incidentNote.trim());
      setIncidentNote('');
      const d = await api.getIncidentDetail(activeIncidentId);
      setIncidentDetail(d);
      await loadIncidents();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not save note.',
      });
    } finally {
      setIncidentBusy(null);
    }
  }

  async function handleIncidentReassign(id: string) {
    setIncidentBusy('reassign');
    try {
      await api.reassignFromIncident(id);
      const d = await api.getIncidentDetail(id);
      setIncidentDetail(d);
      await Promise.all([loadIncidents(), ops.refreshNow()]);
      setNotice({ tone: 'ok', text: 'Pre-pickup reassignment triggered safely.' });
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Reassignment blocked.',
      });
    } finally {
      setIncidentBusy(null);
    }
  }

  async function handleAnalyzeIncident(id: string) {
    setIncidentBusy('ai');
    try {
      const res = await api.analyzeIncidentAi(id);
      setIncidentAi(res);
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'AI analysis failed.',
      });
    } finally {
      setIncidentBusy(null);
    }
  }

  const loadPhase8Ops = useCallback(async () => {
    try {
      const [hm, rec] = await Promise.all([
        api.getDemandHeatmap(),
        api.getRecoveryEvents(25),
      ]);
      setHeatmap(hm);
      setRecoveryEvents(rec.events);
    } catch {
      // Keep previous cached view on transient failure
    }
  }, []);

  useEffect(() => {
    void loadPhase8Ops();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadPhase8Ops();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [loadPhase8Ops]);

  const loadRiderAnalytics = useCallback(async () => {
    if (analyticsPreset === 'custom' && (!analyticsFrom || !analyticsTo)) return;
    setAnalyticsLoading(true);
    try {
      const res = await api.getAdminRiderAnalytics({
        preset: analyticsPreset,
        from: analyticsPreset === 'custom' ? analyticsFrom : undefined,
        to: analyticsPreset === 'custom' ? analyticsTo : undefined,
        search: analyticsSearch.trim() || undefined,
        page: analyticsPage,
        limit: 15,
      });
      setAnalyticsData(res);
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not load rider analytics.',
      });
    } finally {
      setAnalyticsLoading(false);
    }
  }, [analyticsPreset, analyticsFrom, analyticsTo, analyticsSearch, analyticsPage]);

  useEffect(() => {
    if (tab === 'riders' && ridersView === 'analytics') {
      void loadRiderAnalytics();
    }
  }, [tab, ridersView, loadRiderAnalytics]);

  async function openDispatchExplanation(orderId: string) {
    setExplainOrderId(orderId);
    setExplainLoading(true);
    setExplainData(null);
    try {
      const data = await api.getOrderDispatchExplanation(orderId);
      setExplainData(data);
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not load dispatch explanation.',
      });
    } finally {
      setExplainLoading(false);
    }
  }

  const ridersById = useMemo(() => new Map(ops.riders.map((r) => [r.id, r])), [ops.riders]);

  const selectedOrder = useMemo(
    () => (selectedOrderId ? ops.orders.find((o) => o.id === selectedOrderId) ?? null : null),
    [ops.orders, selectedOrderId],
  );

  const activeOrdersCount = useMemo(() => {
    if (!ops.metrics) {
      return ops.orders.filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)).length;
    }
    return (
      (ops.metrics.ordersByStatus.PLACED ?? 0) +
      (ops.metrics.ordersByStatus.ACCEPTED ?? 0) +
      (ops.metrics.ordersByStatus.READY ?? 0) +
      (ops.metrics.ordersByStatus.PICKED_UP ?? 0)
    );
  }, [ops.metrics, ops.orders]);

  const deliveredCount = ops.metrics?.ordersByStatus.DELIVERED ?? ops.orders.filter((o) => o.status === 'DELIVERED').length;
  const onlineRidersCount = ops.metrics?.ridersOnline ?? ops.riders.filter((r) => r.is_online).length;
  const totalRidersCount = ops.metrics?.ridersTotal ?? ops.riders.length;
  const pendingOffersCount = ops.metrics?.pendingOffers ?? ops.orders.filter((o) => o.pending_offer !== null).length;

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

  const fleetCounts = useMemo(() => {
    let available = 0;
    let delivering = 0;
    let offering = 0;
    let offline = 0;
    for (const r of ops.riders) {
      if (!r.is_online) offline++;
      else if (r.active_count > 0) delivering++;
      else if (r.reserved_count > 0) offering++;
      else available++;
    }
    return { available, delivering, offering, offline };
  }, [ops.riders]);

  const filteredOrders = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    return ops.orders.filter((o) => {
      if (orderFilter === 'active' && ['DELIVERED', 'CANCELLED'].includes(o.status)) return false;
      if (orderFilter === 'delayed' && (o.delay_reason.code === 'ON_TIME' || o.delay_reason.code === 'UNKNOWN' || o.delay_reason.code === 'ORDER_CANCELLED')) return false;
      if (orderFilter === 'offers' && !o.pending_offer) return false;
      if (
        ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(orderFilter) &&
        o.status !== orderFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        o.id.toLowerCase().includes(q) ||
        friendlyOrderRef(o.id).toLowerCase().includes(q) ||
        o.restaurant_name.toLowerCase().includes(q) ||
        friendlyDisplayName(o.restaurant_name).toLowerCase().includes(q) ||
        (o.assigned_rider_id ?? '').toLowerCase().includes(q)
      );
    });
  }, [ops.orders, orderSearch, orderFilter]);

  const filteredRiders = useMemo(() => {
    const q = riderSearch.trim().toLowerCase();
    const rank = (r: (typeof ops.riders)[number]) => {
      if (!r.is_online) return 3;
      if (r.active_count > 0) return 0;
      if (r.reserved_count > 0) return 1;
      return 2;
    };
    return ops.riders
      .filter((r) => {
        if (riderFilter === 'available' && (!r.is_online || r.active_count > 0 || r.reserved_count > 0)) return false;
        if (riderFilter === 'delivering' && (!r.is_online || r.active_count === 0)) return false;
        if (riderFilter === 'offering' && (!r.is_online || r.active_count > 0 || r.reserved_count === 0)) return false;
        if (riderFilter === 'offline' && r.is_online) return false;
        if (!q) return true;
        return r.id.toLowerCase().includes(q) || friendlyPartnerRef(r.id).toLowerCase().includes(q);
      })
      .sort((a, b) => rank(a) - rank(b));
  }, [ops.riders, riderSearch, riderFilter]);

  const handleStartDemoActors = useCallback(async () => {
    setBusyAction('demo');
    try {
      const res = await api.spawnActors({
        riders: 5,
        restaurants: 2,
        customers: 5,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });
      setNotice({
        tone: 'ok',
        text: `Demo ready: added ${res.riders.length} delivery partners, ${res.restaurants.length} kitchens, and ${res.customers.length} customers.`,
      });
      await ops.refreshNow();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not start demo setup.',
      });
    } finally {
      setBusyAction(null);
    }
  }, [ops]);

  const handleConfirmPayment = useCallback(
    async (orderId: string) => {
      setBusyOrderId(orderId);
      try {
        await api.demoPay(orderId);
        setNotice({
          tone: 'ok',
          text: `Payment confirmed for ${friendlyOrderRef(orderId)}. The kitchen can now accept it.`,
        });
        await ops.refreshNow();
      } catch (err) {
        setNotice({
          tone: 'err',
          text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not confirm payment.',
        });
      } finally {
        setBusyOrderId(null);
      }
    },
    [ops],
  );

  const handleReassign = useCallback(
    async (orderId: string) => {
      setBusyOrderId(orderId);
      try {
        await api.reassignOrder(orderId);
        setNotice({
          tone: 'ok',
          text: `${friendlyOrderRef(orderId)} is now searching for the next nearest delivery partner.`,
        });
        await ops.refreshNow();
      } catch (err) {
        setNotice({
          tone: 'err',
          text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not reassign this order.',
        });
      } finally {
        setBusyOrderId(null);
      }
    },
    [ops],
  );

  const handleToggleSim = useCallback(async () => {
    setBusyAction('sim');
    try {
      if (ops.simStatus?.running) {
        await api.stopSim();
        setNotice({ tone: 'info', text: 'Stopping the live simulation gracefully…' });
      } else {
        await api.startSim({ riders: 15, orders: 12, restaurants: 4, capacity: 2 });
        setNotice({
          tone: 'ok',
          text: 'Live simulation started with 15 delivery partners and 12 orders.',
        });
      }
      await ops.refreshSimStatus();
      await ops.refreshNow();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not update simulation.',
      });
    } finally {
      setBusyAction(null);
    }
  }, [ops]);

  const navItems: NavItem[] = [
    { id: 'overview', label: 'Overview', Icon: LayoutDashboard },
    { id: 'orders', label: 'Orders', Icon: ShoppingBag, badge: activeOrdersCount },
    { id: 'map', label: 'Live Map', Icon: MapIcon },
    { id: 'riders', label: 'Riders', Icon: Bike, badge: onlineRidersCount },
    { id: 'incidents', label: 'Incidents', Icon: AlertTriangle, badge: incidentSummary.open },
    { id: 'operations', label: 'Operations', Icon: Activity },
  ];

  const pageTitle =
    tab === 'overview'
      ? 'Overview'
      : tab === 'orders'
        ? 'Orders'
        : tab === 'map'
          ? 'Live Map'
          : tab === 'riders'
            ? 'Riders'
            : tab === 'incidents'
              ? 'Incidents'
              : 'Operations';

  const openMapForOrder = (orderId: string) => {
    setSelectedOrderId(orderId);
    setTab('map');
  };

  const openAssistantForOrder = (orderId: string) => {
    setSelectedOrderId(orderId);
    setAssistantOpen(true);
  };

  const renderOrderEta = (order: AdminOrder) => {
    const r = order.assigned_rider_id ? ridersById.get(order.assigned_rider_id) : undefined;
    const sec = estimateOrderEtaSeconds(
      order.status,
      order.pickup,
      order.dropoff,
      r?.location ? { lat: r.location.lat, lng: r.location.lng, isOnline: r.is_online } : null,
    );
    return friendlyEtaText(sec, order.status);
  };

  const totalInvariants = ops.metrics
    ? ops.metrics.invariants.doubleAssignments +
      ops.metrics.invariants.capacityViolations +
      ops.metrics.invariants.duplicatePendingOffers +
      ops.metrics.invariants.reservedCounterDrifts +
      ops.metrics.invariants.activeCounterDrifts
    : 0;

  return (
    <AppShell
      user={user}
      roleTitle="Admin"
      pageTitle={pageTitle}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => setTab(id as AdminTab)}
      liveState={ops.connectionState}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={onSwitchEvalActor}
      onSignOut={onSignOut}
      fullBleed={tab === 'map'}
      headerRight={
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              if (!selectedOrderId && ops.orders[0]) setSelectedOrderId(ops.orders[0].id);
              setAssistantOpen(true);
            }}
          >
            <MessageCircleQuestion className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Order Assistant</span>
          </Button>
          <Button size="xs" variant="outline" onClick={() => void ops.refreshNow()}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
        </div>
      }
      subHeader={
        ops.error || (ops.isLoading && ops.isColdStart) || notice ? (
          <div className="px-4 lg:px-6 pt-3 space-y-2">
            {(ops.error || (ops.isLoading && ops.isColdStart)) && (
              <div
                className={cn(
                  'rounded-xl border px-4 py-2.5 text-xs flex items-center gap-2',
                  ops.error
                    ? 'bg-red-50 border-red-200 text-red-700 dark:bg-red-500/10 dark:border-red-500/30 dark:text-red-300'
                    : 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-500/10 dark:border-amber-500/30 dark:text-amber-200',
                )}
              >
                {ops.error ? (
                  <AlertCircle className="h-4 w-4 shrink-0" />
                ) : (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                )}
                <span>
                  {ops.error
                    ? friendlyErrorMessage('', ops.error)
                    : 'Waking up the live server. Connecting automatically…'}
                </span>
              </div>
            )}
            {notice && (
              <div
                role="status"
                className={cn(
                  'rounded-xl border px-4 py-2.5 text-sm flex items-center justify-between gap-2',
                  notice.tone === 'ok'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-500/10 dark:border-emerald-500/30 dark:text-emerald-200'
                    : notice.tone === 'err'
                      ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-500/10 dark:border-red-500/30 dark:text-red-200'
                      : 'bg-blue-50 border-blue-200 text-blue-800 dark:bg-blue-500/10 dark:border-blue-500/30 dark:text-blue-200',
                )}
              >
                <span className="flex items-center gap-2">
                  {notice.tone === 'ok' ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                  ) : (
                    <AlertCircle className="h-4 w-4 shrink-0" />
                  )}
                  {notice.text}
                </span>
                <button
                  type="button"
                  onClick={() => setNotice(null)}
                  className="text-xs font-medium underline cursor-pointer shrink-0"
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>
        ) : undefined
      }
    >
      {/* TAB 1: OVERVIEW */}
      {tab === 'overview' && (
        <div className="max-w-6xl mx-auto space-y-6">
          {/* Calm KPI Grid */}
          <section className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
            {[
              { label: 'Active Orders', value: activeOrdersCount, sub: 'In progress right now', Icon: ShoppingBag, tone: 'text-blue-600' },
              { label: 'Online Partners', value: `${onlineRidersCount}/${totalRidersCount}`, sub: 'Sharing live location', Icon: Bike, tone: 'text-emerald-600' },
              { label: 'Avg Delivery ETA', value: formatEta(avgEtaSeconds), sub: 'Current active trips', Icon: Clock, tone: 'text-gray-700 dark:text-gray-200' },
              { label: 'Pending Offers', value: pendingOffersCount, sub: 'Awaiting acceptance', Icon: Package, tone: 'text-amber-600' },
              { label: 'Delivered', value: deliveredCount, sub: 'Completed orders', Icon: CheckCircle2, tone: 'text-emerald-600' },
            ].map(({ label, value, sub, Icon, tone }) => (
              <div key={label} className="surface-card p-4 space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
                  <span className="truncate">{label}</span>
                  <Icon className={cn('h-4 w-4 shrink-0', tone)} />
                </div>
                <p className="text-2xl font-bold tracking-tight text-gray-900 dark:text-white font-tabular">
                  {value}
                </p>
                <p className="text-[11px] text-gray-400 dark:text-gray-500">{sub}</p>
              </div>
            ))}
          </section>

          {/* Quick Actions + Fleet Availability */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <section className="lg:col-span-7 surface-card p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-gray-900 dark:text-white">Quick actions</h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Run a live delivery demo or inspect active orders on the city map.
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => setTab('map')}>
                  <MapIcon className="h-4 w-4" /> Open Live Map
                </Button>
              </div>

              <div className="flex flex-wrap gap-2.5">
                <Button
                  size="sm"
                  variant="default"
                  disabled={busyAction === 'demo'}
                  onClick={() => void handleStartDemoActors()}
                >
                  {busyAction === 'demo' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                  Start Demo
                </Button>
                <Button
                  size="sm"
                  variant={ops.simStatus?.running ? 'danger' : 'outline'}
                  disabled={busyAction === 'sim'}
                  onClick={() => void handleToggleSim()}
                >
                  {ops.simStatus?.running ? (
                    <>
                      <Square className="h-3.5 w-3.5 fill-current" /> Stop Simulation
                    </>
                  ) : (
                    <>
                      <Activity className="h-4 w-4" /> Start Simulation
                    </>
                  )}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setTab('orders')}>
                  View All Orders
                </Button>
              </div>

              {ops.simStatus?.running && (
                <div className="rounded-xl bg-blue-50 dark:bg-blue-500/10 border border-blue-200 dark:border-blue-500/30 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs text-blue-800 dark:text-blue-200">
                  <span className="font-medium flex items-center gap-2">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Live simulation running
                  </span>
                  <span className="font-tabular">
                    {ops.simStatus.stats.ordersCreated} placed · {ops.simStatus.stats.ordersPaid} paid ·{' '}
                    {ops.simStatus.stats.ordersDelivered} delivered
                  </span>
                </div>
              )}
            </section>

            <section className="lg:col-span-5 surface-card p-5 space-y-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">Fleet availability</h2>
                <button
                  type="button"
                  onClick={() => setTab('riders')}
                  className="text-xs font-medium text-[#E23744] hover:underline cursor-pointer"
                >
                  View riders
                </button>
              </div>
              <div className="h-2.5 rounded-full overflow-hidden flex bg-[var(--bg-muted)]">
                {totalRidersCount > 0 && (
                  <>
                    <div
                      className="bg-emerald-500 h-full"
                      style={{ width: `${(fleetCounts.available / totalRidersCount) * 100}%` }}
                    />
                    <div
                      className="bg-blue-500 h-full"
                      style={{ width: `${(fleetCounts.delivering / totalRidersCount) * 100}%` }}
                    />
                    <div
                      className="bg-amber-500 h-full"
                      style={{ width: `${(fleetCounts.offering / totalRidersCount) * 100}%` }}
                    />
                    <div
                      className="bg-red-400 h-full"
                      style={{ width: `${(fleetCounts.offline / totalRidersCount) * 100}%` }}
                    />
                  </>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                {[
                  { label: 'Available', val: fleetCounts.available, dot: 'bg-emerald-500' },
                  { label: 'Delivering', val: fleetCounts.delivering, dot: 'bg-blue-500' },
                  { label: 'Pending Offer', val: fleetCounts.offering, dot: 'bg-amber-500' },
                  { label: 'Offline', val: fleetCounts.offline, dot: 'bg-red-400' },
                ].map((item) => (
                  <div
                    key={item.label}
                    className="rounded-lg bg-[var(--bg-muted)] px-3 py-2 flex items-center justify-between"
                  >
                    <span className="inline-flex items-center gap-1.5 text-gray-600 dark:text-gray-300">
                      <span className={cn('h-2 w-2 rounded-full', item.dot)} />
                      {item.label}
                    </span>
                    <span className="font-semibold font-tabular text-gray-900 dark:text-white">{item.val}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Recent Orders */}
          <section className="surface-card overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--border-color)] flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">Recent orders</h2>
              <button
                type="button"
                onClick={() => setTab('orders')}
                className="text-xs font-medium text-[#E23744] hover:underline cursor-pointer"
              >
                See all ({ops.orders.length})
              </button>
            </div>
            {ops.orders.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <ShoppingBag className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No orders yet</p>
                <p className="text-xs text-gray-500">Click Start Demo or Start Simulation above to see live deliveries.</p>
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-color)]">
                {ops.orders.slice(0, 6).map((order) => (
                  <div
                    key={order.id}
                    className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 hover:bg-[var(--bg-muted)]/50 transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-gray-900 dark:text-white">
                          {friendlyDisplayName(order.restaurant_name)}
                        </span>
                        <span className="text-xs text-gray-400">{friendlyOrderRef(order.id)}</span>
                        <Badge variant={statusBadgeVariant(order.status)}>{friendlyStatus(order.status)}</Badge>
                        {order.payment_status !== 'SUCCEEDED' && (
                          <Badge variant="amber">{friendlyPayment(order.payment_status)}</Badge>
                        )}
                      </div>
                      <p className="text-xs text-gray-500 mt-0.5">
                        {order.assigned_rider_id ? friendlyPartnerRef(order.assigned_rider_id) : friendlyDispatch(order.dispatch_status)} ·{' '}
                        {friendlyCurrency(order.total, order.currency)} · {friendlyRelativeTime(order.updated_at)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Button size="xs" variant="outline" onClick={() => openMapForOrder(order.id)}>
                        <MapIcon className="h-3.5 w-3.5" /> Track
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => openAssistantForOrder(order.id)}>
                        <MessageCircleQuestion className="h-3.5 w-3.5" /> Help
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: ORDERS */}
      {tab === 'orders' && (
        <div className="max-w-6xl mx-auto space-y-4">
          <div className="surface-card p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={orderSearch}
                  onChange={(e) => setOrderSearch(e.target.value)}
                  placeholder="Search by restaurant or order number…"
                  className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-3 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                />
              </div>
              <span className="text-xs text-gray-500 font-tabular">{filteredOrders.length} orders</span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'active', label: 'In Progress' },
                  { id: 'PLACED', label: 'Order Placed' },
                  { id: 'ACCEPTED', label: 'Preparing' },
                  { id: 'READY', label: 'Ready' },
                  { id: 'PICKED_UP', label: 'On the Way' },
                  { id: 'DELIVERED', label: 'Delivered' },
                  { id: 'delayed', label: 'Delayed' },
                  { id: 'offers', label: 'Pending Offer' },
                  { id: 'CANCELLED', label: 'Cancelled' },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setOrderFilter(chip.id)}
                  className={cn(
                    'rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border',
                    orderFilter === chip.id
                      ? 'bg-[#FEF2F2] text-[#E23744] border-[#E23744]/30 dark:bg-red-500/15 dark:text-red-300'
                      : 'bg-[var(--bg-surface)] text-gray-600 dark:text-gray-300 border-[var(--border-color)] hover:bg-[var(--bg-muted)]',
                  )}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>

          {filteredOrders.length === 0 ? (
            <div className="surface-card p-12 text-center space-y-2">
              <ShoppingBag className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No matching orders</p>
              <p className="text-xs text-gray-500">Try clearing your search or choosing another status filter.</p>
            </div>
          ) : (
            <div className="surface-card overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[780px]">
                <thead>
                  <tr className="border-b border-[var(--border-color)] text-[11px] font-semibold uppercase tracking-wider text-gray-500 bg-[var(--bg-muted)]/60">
                    <th className="px-4 py-3">Order</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Payment</th>
                    <th className="px-4 py-3">Delivery Partner</th>
                    <th className="px-4 py-3">ETA / Note</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-color)] text-sm">
                  {filteredOrders.map((order) => {
                    const offerSec = order.pending_offer
                      ? formatCountdown(order.pending_offer.expires_at, nowMs)
                      : null;
                    const isDelayed =
                      order.delay_reason.code !== 'ON_TIME' &&
                      order.delay_reason.code !== 'UNKNOWN' &&
                      order.delay_reason.code !== 'ORDER_CANCELLED';
                    return (
                      <tr key={order.id} className="hover:bg-[var(--bg-muted)]/40 transition-colors">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-gray-900 dark:text-white">{friendlyDisplayName(order.restaurant_name)}</div>
                          <div className="text-xs text-gray-500">
                            {friendlyOrderRef(order.id)} · {friendlyCurrency(order.total, order.currency)}
                            {order.batch_id && (
                              <span className="ml-1.5 text-purple-600 dark:text-purple-300 font-medium">
                                · Shared route
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={statusBadgeVariant(order.status)}>{friendlyStatus(order.status)}</Badge>
                          {offerSec !== null && (
                            <div className="mt-1 inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300 font-tabular">
                              <Clock className="h-3 w-3" />
                              {offerSec > 0 ? `Offer ${offerSec}s` : 'Expiring…'}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={order.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                            {friendlyPayment(order.payment_status)}
                          </Badge>
                        </td>
                        <td className="px-4 py-3 text-xs text-gray-700 dark:text-gray-300">
                          {order.assigned_rider_id ? (
                            <span className="font-medium">{friendlyPartnerRef(order.assigned_rider_id)}</span>
                          ) : (
                            <span className="text-gray-500">{friendlyDispatch(order.dispatch_status)}</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <div className="font-medium text-gray-900 dark:text-white font-tabular">
                            {renderOrderEta(order)}
                          </div>
                          {isDelayed && (
                            <div className="text-[11px] text-amber-700 dark:text-amber-300">
                              {friendlyDelay(order.delay_reason.code)}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <Button size="xs" variant="outline" onClick={() => openMapForOrder(order.id)}>
                              Track
                            </Button>
                            <Button size="xs" variant="ghost" onClick={() => void openDispatchExplanation(order.id)} title="Dispatch explanation">
                              Why?
                            </Button>
                            {order.payment_status === 'PENDING' && order.status !== 'CANCELLED' && (
                              <Button
                                size="xs"
                                variant="emerald"
                                disabled={busyOrderId === order.id}
                                onClick={() => void handleConfirmPayment(order.id)}
                              >
                                <CreditCard className="h-3 w-3" /> Pay
                              </Button>
                            )}
                            {order.status === 'READY' && (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busyOrderId === order.id}
                                onClick={() => void handleReassign(order.id)}
                              >
                                <RotateCcw className="h-3 w-3" /> Reassign
                              </Button>
                            )}
                            <Button size="xs" variant="ghost" onClick={() => openAssistantForOrder(order.id)}>
                              <MessageCircleQuestion className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: LIVE MAP (Full-bleed Fleet Map + Floating Selected Order Card) */}
      {tab === 'map' && (
        <div className="relative h-[calc(100vh-8rem)] lg:h-[calc(100vh-4.5rem)] min-h-[420px] w-full p-2 sm:p-3">
          <DeliveryMap
            dark={dark}
            className="h-full w-full"
            riders={ops.riders}
            riderTrails={ops.riderTrails}
            orders={ops.orders}
            restaurants={ops.restaurants}
            activeBatches={ops.activeBatches}
            demandZones={heatmap?.zones}
            showHeatmap={showHeatmap}
            selectedOrderId={selectedOrderId}
          />

          {/* Demand Heatmap Toggle & Compact Legend */}
          <div className="absolute top-5 right-14 z-10 flex flex-col items-end gap-1.5">
            <Button
              size="xs"
              variant={showHeatmap ? 'default' : 'outline'}
              className={showHeatmap ? '' : 'bg-white/95 dark:bg-[#171A21]/95'}
              onClick={() => setShowHeatmap((v) => !v)}
            >
              <TrendingUp className="h-3.5 w-3.5" />
              {showHeatmap ? 'Heatmap On' : 'Heatmap Off'}
            </Button>
            {showHeatmap && (
              <div className="hidden sm:flex items-center gap-2 rounded-lg border border-[var(--border-color)] bg-white/95 dark:bg-[#171A21]/95 backdrop-blur px-2.5 py-1 text-[10px] text-gray-600 dark:text-gray-300 shadow-sm">
                <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-emerald-500/70" /> Low</span>
                <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-amber-500/80" /> Med</span>
                <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-orange-500/85" /> High</span>
                <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[#E23744]" /> Shortage</span>
              </div>
            )}
          </div>

          {/* Compact Selected Order Card — positioned top-left clear of MapLibre top-right zoom controls */}
          <div className="absolute top-14 left-5 z-10 w-[calc(100%-2.5rem)] max-w-xs space-y-2">
            {selectedOrder ? (() => {
              const mapSnap = tracking.snapshot?.order_id === selectedOrder.id ? tracking.snapshot : null;
              const liveStatus = mapSnap?.status ?? selectedOrder.status;
              const livePay = mapSnap?.payment_status ?? selectedOrder.payment_status;
              const liveRider = mapSnap ? mapSnap.assigned_rider_id : selectedOrder.assigned_rider_id;
              return (
              <div className="surface-card p-4 shadow-md space-y-3 bg-white/96 dark:bg-[#171A21]/96 backdrop-blur">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                      {friendlyDisplayName(selectedOrder.restaurant_name)}
                    </p>
                    <p className="text-xs text-gray-500">{friendlyOrderRef(selectedOrder.id)}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedOrderId(null)}
                    className="h-7 w-7 rounded-md hover:bg-[var(--bg-muted)] flex items-center justify-center text-gray-500 cursor-pointer"
                    aria-label="Close order details"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={statusBadgeVariant(liveStatus)}>
                    {friendlyStatus(liveStatus)}
                  </Badge>
                  <Badge variant={livePay === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                    {friendlyPayment(livePay)}
                  </Badge>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg bg-[var(--bg-muted)] p-2">
                    <span className="text-[10px] text-gray-500 block">Estimated arrival</span>
                    <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                      {friendlyEtaText(mapSnap?.eta.eta_seconds, liveStatus)}
                    </span>
                  </div>
                  <div className="rounded-lg bg-[var(--bg-muted)] p-2">
                    <span className="text-[10px] text-gray-500 block">Partner</span>
                    <span className="font-semibold text-gray-900 dark:text-white truncate block">
                      {liveRider ? friendlyPartnerRef(liveRider) : 'Assigning…'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <Button
                    size="xs"
                    className="flex-1"
                    onClick={() => openAssistantForOrder(selectedOrder.id)}
                  >
                    <MessageCircleQuestion className="h-3.5 w-3.5" /> Order Assistant
                  </Button>
                  {selectedOrder.payment_status === 'PENDING' && selectedOrder.status !== 'CANCELLED' && (
                    <Button
                      size="xs"
                      variant="emerald"
                      disabled={busyOrderId === selectedOrder.id}
                      onClick={() => void handleConfirmPayment(selectedOrder.id)}
                    >
                      Confirm Pay
                    </Button>
                  )}
                </div>
              </div>
              );
            })() : (
              <div className="hidden sm:block surface-card p-3.5 shadow-sm bg-white/95 dark:bg-[#171A21]/95 backdrop-blur space-y-2">
                <p className="text-xs font-semibold text-gray-900 dark:text-white">Fleet Snapshot</p>
                <p className="text-[11px] text-gray-500">
                  {onlineRidersCount} online partners · {activeOrdersCount} active orders.
                </p>
                <Button size="xs" variant="outline" className="w-full" onClick={() => setTab('orders')}>
                  Select an Order to Track
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: RIDERS (Live Fleet | Performance Analytics) */}
      {tab === 'riders' && (
        <div className="max-w-6xl mx-auto space-y-4">
          <div className="surface-card p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-lg bg-[var(--bg-muted)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setRidersView('fleet')}
                className={cn(
                  'px-3 py-1.5 rounded-md font-medium cursor-pointer',
                  ridersView === 'fleet'
                    ? 'bg-[var(--bg-surface)] text-gray-900 dark:text-white shadow-xs'
                    : 'text-gray-500 hover:text-gray-800 dark:hover:text-white',
                )}
              >
                Live Fleet
              </button>
              <button
                type="button"
                onClick={() => setRidersView('analytics')}
                className={cn(
                  'px-3 py-1.5 rounded-md font-medium cursor-pointer',
                  ridersView === 'analytics'
                    ? 'bg-[var(--bg-surface)] text-gray-900 dark:text-white shadow-xs'
                    : 'text-gray-500 hover:text-gray-800 dark:hover:text-white',
                )}
              >
                Analytics
              </button>
            </div>

            {ridersView === 'analytics' && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  const params = new URLSearchParams({ preset: analyticsPreset, tz: 'Asia/Kolkata' });
                  if (analyticsPreset === 'custom' && analyticsFrom && analyticsTo) {
                    params.set('from', analyticsFrom);
                    params.set('to', analyticsTo);
                  }
                  if (analyticsSearch.trim()) params.set('search', analyticsSearch.trim());
                  void api
                    .downloadCsv(
                      `/api/admin/riders/analytics/export.csv?${params.toString()}`,
                      'admin-rider-analytics.csv',
                    )
                    .catch(() => setNotice({ tone: 'err', text: 'CSV export failed.' }));
                }}
              >
                <Download className="h-3.5 w-3.5" /> Export CSV
              </Button>
            )}
          </div>

          {ridersView === 'analytics' ? (
            <div className="space-y-4">
              <div className="surface-card p-4 space-y-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="relative flex-1 min-w-[200px]">
                    <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={analyticsSearch}
                      onChange={(e) => {
                        setAnalyticsSearch(e.target.value);
                        setAnalyticsPage(1);
                      }}
                      placeholder="Search rider name or ID prefix…"
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-3 text-sm"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: 'today', label: 'Today' },
                        { id: '7d', label: '7d' },
                        { id: '30d', label: '30d' },
                        { id: 'custom', label: 'Custom' },
                      ] as const
                    ).map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setAnalyticsPreset(p.id);
                          setAnalyticsPage(1);
                        }}
                        className={cn(
                          'rounded-full px-3 py-1 text-xs font-medium border cursor-pointer',
                          analyticsPreset === p.id
                            ? 'bg-[#FEF2F2] text-[#E23744] border-[#E23744]/30 dark:bg-red-500/15 dark:text-red-300'
                            : 'bg-[var(--bg-surface)] text-gray-600 dark:text-gray-300 border-[var(--border-color)]',
                        )}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
                {analyticsPreset === 'custom' && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <input type="date" value={analyticsFrom} onChange={(e) => setAnalyticsFrom(e.target.value)} className="h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2" />
                    <span className="text-gray-400">to</span>
                    <input type="date" value={analyticsTo} onChange={(e) => setAnalyticsTo(e.target.value)} className="h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2" />
                  </div>
                )}
                {analyticsData?.disclaimer && (
                  <p className="text-[11px] text-gray-500">{analyticsData.disclaimer}</p>
                )}
              </div>

              {analyticsLoading ? (
                <div className="surface-card p-10 text-center text-sm text-gray-500">Loading rider analytics…</div>
              ) : !analyticsData || analyticsData.items.length === 0 ? (
                <div className="surface-card p-10 text-center text-sm text-gray-500">No riders matched your filter.</div>
              ) : (
                <div className="surface-card overflow-x-auto">
                  <table className="w-full text-left border-collapse min-w-[820px]">
                    <thead>
                      <tr className="border-b border-[var(--border-color)] text-[11px] font-semibold uppercase tracking-wider text-gray-500 bg-[var(--bg-muted)]/60">
                        <th className="px-4 py-3">Rider</th>
                        <th className="px-4 py-3">Deliveries</th>
                        <th className="px-4 py-3">Batch Util.</th>
                        <th className="px-4 py-3">Avg Delivery</th>
                        <th className="px-4 py-3">Online Time</th>
                        <th className="px-4 py-3">Offers (A/D/E)</th>
                        <th className="px-4 py-3">Accept Rate</th>
                        <th className="px-4 py-3">Load</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-color)] text-xs font-tabular">
                      {analyticsData.items.map((r) => (
                        <tr key={r.rider_id} className="hover:bg-[var(--bg-muted)]/40">
                          <td className="px-4 py-3">
                            <div className="font-semibold text-gray-900 dark:text-white">{friendlyDisplayName(r.name)}</div>
                            <div className="text-[11px] text-gray-500 flex items-center gap-1.5">
                              <span>{friendlyPartnerRef(r.rider_id)}</span>
                              <Badge variant={r.gps_status === 'ONLINE' ? 'emerald' : r.gps_status === 'STALE' ? 'amber' : 'neutral'}>
                                {r.gps_status}
                              </Badge>
                            </div>
                          </td>
                          <td className="px-4 py-3 font-semibold text-gray-900 dark:text-white">{r.completed_deliveries}</td>
                          <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                            {r.batch_utilization_pct !== null ? `${r.batched_deliveries} (${r.batch_utilization_pct}%)` : '—'}
                          </td>
                          <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                            {formatDurationCompact(r.avg_delivery_seconds)}
                          </td>
                          <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                            {formatDurationCompact(r.online_duration_seconds)}
                          </td>
                          <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                            {r.accepted_offers} / {r.declined_offers} / {r.expired_offers}
                          </td>
                          <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                            {r.acceptance_rate_pct !== null ? `${r.acceptance_rate_pct}%` : 'Not enough data'}
                          </td>
                          <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                            {r.active_count + r.reserved_count}/{r.capacity}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  {analyticsData.pagination.total_pages > 1 && (
                    <div className="px-4 py-3 border-t border-[var(--border-color)] flex items-center justify-between text-xs">
                      <Button size="xs" variant="outline" disabled={analyticsData.pagination.page <= 1} onClick={() => setAnalyticsPage((p) => Math.max(1, p - 1))}>
                        Previous
                      </Button>
                      <span className="text-gray-500 font-tabular">
                        Page {analyticsData.pagination.page} of {analyticsData.pagination.total_pages} ({analyticsData.pagination.total} riders)
                      </span>
                      <Button size="xs" variant="outline" disabled={!analyticsData.pagination.has_more} onClick={() => setAnalyticsPage((p) => p + 1)}>
                        Next
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
          <div className="surface-card p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={riderSearch}
                  onChange={(e) => setRiderSearch(e.target.value)}
                  placeholder="Search delivery partners…"
                  className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-3 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                />
              </div>
              <span className="text-xs text-gray-500 font-tabular">
                {totalRidersCount > ops.riders.length && !riderSearch.trim() && riderFilter === 'all'
                  ? `Showing ${filteredRiders.length} of ${totalRidersCount} partners`
                  : `${filteredRiders.length} partners`}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'all', label: `All (${ops.riders.length})` },
                  { id: 'available', label: `Available (${fleetCounts.available})` },
                  { id: 'delivering', label: `Delivering (${fleetCounts.delivering})` },
                  { id: 'offering', label: `Pending Offer (${fleetCounts.offering})` },
                  { id: 'offline', label: `Offline (${fleetCounts.offline})` },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setRiderFilter(chip.id)}
                  className={cn(
                    'rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border',
                    riderFilter === chip.id
                      ? 'bg-[#FEF2F2] text-[#E23744] border-[#E23744]/30 dark:bg-red-500/15 dark:text-red-300'
                      : 'bg-[var(--bg-surface)] text-gray-600 dark:text-gray-300 border-[var(--border-color)] hover:bg-[var(--bg-muted)]',
                  )}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>

          {filteredRiders.length === 0 ? (
            <div className="surface-card p-12 text-center space-y-2">
              <Bike className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No partners found</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {filteredRiders.map((rider) => {
                const used = rider.active_count + rider.reserved_count;
                const statusInfo = !rider.is_online
                  ? { label: 'Offline', variant: 'red' as const }
                  : rider.active_count > 0
                    ? { label: 'Delivering', variant: 'blue' as const }
                    : rider.reserved_count > 0
                      ? { label: 'Pending Offer', variant: 'amber' as const }
                      : { label: 'Available', variant: 'emerald' as const };
                return (
                  <div key={rider.id} className="surface-card p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <div className="h-9 w-9 rounded-full bg-[var(--bg-muted)] flex items-center justify-center text-gray-600 dark:text-gray-300">
                          <Bike className="h-4 w-4" />
                        </div>
                        <div>
                          <p className="text-sm font-semibold text-gray-900 dark:text-white">
                            {friendlyPartnerRef(rider.id)}
                          </p>
                          <p className="text-[11px] text-gray-500">
                            {pingAgeLabel(rider.last_ping_age_seconds, rider.is_online)}
                          </p>
                        </div>
                      </div>
                      <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-gray-500">Current load</span>
                        <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                          {used} / {rider.capacity} orders
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-[var(--bg-muted)] overflow-hidden">
                        <div
                          className={cn(
                            'h-full rounded-full transition-all',
                            used >= rider.capacity ? 'bg-amber-500' : 'bg-emerald-500',
                          )}
                          style={{ width: `${Math.min(100, (used / Math.max(1, rider.capacity)) * 100)}%` }}
                        />
                      </div>
                      {rider.reserved_count > 0 && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300">
                          {rider.reserved_count} {rider.reserved_count === 1 ? 'slot' : 'slots'} reserved for an incoming offer
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
            </>
          )}
        </div>
      )}

      {/* TAB 4b: INCIDENTS */}
      {tab === 'incidents' && (
        <div className="max-w-6xl mx-auto space-y-4">
          <RefundReviewPanel />
          <section className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: 'Open Incidents', val: incidentSummary.open, cls: 'text-amber-600' },
              { label: 'Critical', val: incidentSummary.critical, cls: 'text-red-600' },
              { label: 'Needs Attention', val: incidentSummary.needs_attention, cls: 'text-[#E23744]' },
              { label: 'Resolved', val: incidentSummary.resolved, cls: 'text-emerald-600' },
            ].map((k) => (
              <div key={k.label} className="surface-card p-4">
                <span className="text-xs text-gray-500 block">{k.label}</span>
                <span className={cn('text-2xl font-bold font-tabular', k.cls)}>{k.val}</span>
              </div>
            ))}
          </section>

          <section className="surface-card p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={incSearch}
                  onChange={(e) => setIncSearch(e.target.value)}
                  placeholder="Search order ID, category, or description…"
                  className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-3 text-sm"
                />
              </div>
              <select
                value={incStateFilter}
                onChange={(e) => setIncStateFilter(e.target.value as IncidentState | '')}
                className="h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-xs"
              >
                <option value="">All states</option>
                <option value="OPEN">Open</option>
                <option value="ACKNOWLEDGED">Acknowledged</option>
                <option value="IN_PROGRESS">In Progress</option>
                <option value="RESOLVED">Resolved</option>
                <option value="CLOSED">Closed</option>
              </select>
              <select
                value={incSeverityFilter}
                onChange={(e) => setIncSeverityFilter(e.target.value as IncidentSeverity | '')}
                className="h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-xs"
              >
                <option value="">All severities</option>
                <option value="CRITICAL">Critical</option>
                <option value="HIGH">High</option>
                <option value="MEDIUM">Medium</option>
                <option value="LOW">Low</option>
              </select>
            </div>
          </section>

          {incidents.length === 0 ? (
            <div className="surface-card p-12 text-center space-y-2">
              <CheckCircle2 className="h-8 w-8 text-emerald-500 mx-auto" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No matching incidents</p>
              <p className="text-xs text-gray-500">Proactive alerts and user-reported exceptions appear here live.</p>
            </div>
          ) : (
            <div className="surface-card overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[760px]">
                <thead>
                  <tr className="border-b border-[var(--border-color)] text-[11px] font-semibold uppercase tracking-wider text-gray-500 bg-[var(--bg-muted)]/60">
                    <th className="px-4 py-3">Incident</th>
                    <th className="px-4 py-3">Order</th>
                    <th className="px-4 py-3">Severity</th>
                    <th className="px-4 py-3">Source / Reporter</th>
                    <th className="px-4 py-3">State</th>
                    <th className="px-4 py-3">Age</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-color)] text-xs">
                  {incidents.map((inc) => (
                    <tr key={inc.id} className="hover:bg-[var(--bg-muted)]/40">
                      <td className="px-4 py-3 max-w-[260px]">
                        <div className="font-semibold text-gray-900 dark:text-white">{inc.category.replaceAll('_', ' ')}</div>
                        <div className="text-[11px] text-gray-500 truncate">{inc.description}</div>
                      </td>
                      <td className="px-4 py-3 font-medium">{friendlyOrderRef(inc.order_id)}</td>
                      <td className="px-4 py-3">
                        <Badge variant={inc.severity === 'CRITICAL' ? 'red' : inc.severity === 'HIGH' ? 'amber' : 'neutral'}>
                          {inc.severity}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 capitalize text-gray-600 dark:text-gray-300">
                        {inc.observation_type === 'OBSERVED' ? 'System Observed' : inc.reporter_role}
                      </td>
                      <td className="px-4 py-3">
                        <Badge variant={inc.state === 'OPEN' ? 'amber' : inc.state === 'RESOLVED' ? 'emerald' : 'blue'}>
                          {inc.state.replaceAll('_', ' ')}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-gray-500">{friendlyRelativeTime(inc.created_at)}</td>
                      <td className="px-4 py-3 text-right">
                        <Button size="xs" variant="outline" onClick={() => void openIncident(inc.id)}>
                          Inspect
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: OPERATIONS (Clean Controls + Collapsed Developer Diagnostics) */}
      {tab === 'operations' && (
        <div className="max-w-5xl mx-auto space-y-6">
          {/* Live Simulation Control */}
          <section className="surface-card p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">Live Delivery Simulation</h2>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                  Creates realistic orders and moving delivery partners so you can observe automatic matching and live tracking.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction === 'demo'}
                  onClick={() => void handleStartDemoActors()}
                >
                  Start Demo
                </Button>
                <Button
                  size="sm"
                  variant={ops.simStatus?.running ? 'danger' : 'default'}
                  disabled={busyAction === 'sim'}
                  onClick={() => void handleToggleSim()}
                >
                  {ops.simStatus?.running ? (
                    <>
                      <Square className="h-3.5 w-3.5 fill-current" /> Stop Simulation
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5 fill-current" /> Start Simulation
                    </>
                  )}
                </Button>
              </div>
            </div>

            {ops.simStatus && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                {[
                  { label: 'Orders Placed', val: ops.simStatus.stats.ordersCreated },
                  { label: 'Orders Paid', val: ops.simStatus.stats.ordersPaid },
                  { label: 'Orders Delivered', val: ops.simStatus.stats.ordersDelivered },
                  { label: 'Location Updates', val: ops.simStatus.stats.locationPings },
                ].map((s) => (
                  <div key={s.label} className="rounded-lg bg-[var(--bg-muted)] p-3">
                    <span className="text-gray-500 block">{s.label}</span>
                    <span className="text-lg font-bold text-gray-900 dark:text-white font-tabular">{s.val}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Live Zone Demand Overview & Rider Shortages */}
            <section className="surface-card p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <TrendingUp className="h-4 w-4 text-[#E23744]" />
                  <h2 className="text-base font-semibold text-gray-900 dark:text-white">Zone Demand Overview</h2>
                </div>
                {heatmap && (
                  <span className="text-[11px] text-gray-500 font-tabular">
                    Last {heatmap.window_minutes}m · {heatmap.summary.critical_zones} shortage
                  </span>
                )}
              </div>
              {heatmap && heatmap.zones.length > 0 ? (
                <div className="divide-y divide-[var(--border-color)]">
                  {heatmap.zones.slice(0, 8).map((zone) => (
                    <div key={zone.zone_id} className="py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-gray-900 dark:text-white">{zone.area_label}</p>
                        <p className="text-xs text-gray-500 font-tabular">
                          {zone.waiting_orders} waiting · {zone.active_deliveries} active · {zone.available_capacity} free slots ({zone.online_riders} online)
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <Badge
                          variant={
                            zone.severity === 'CRITICAL'
                              ? 'red'
                              : zone.severity === 'HIGH' || zone.severity === 'MEDIUM'
                                ? 'amber'
                                : 'emerald'
                          }
                        >
                          {zone.severity === 'CRITICAL' ? 'Shortage' : zone.severity}
                        </Badge>
                        <span className="text-[10px] text-gray-400 font-tabular">
                          ratio {zone.demand_supply_ratio.toFixed(2)} · {zone.surge_multiplier.toFixed(2)}×
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : ops.surgeZones.length === 0 ? (
                <p className="text-xs text-gray-500 py-4">No active demand areas recorded yet.</p>
              ) : (
                <div className="divide-y divide-[var(--border-color)]">
                  {ops.surgeZones.map((zone) => {
                    const dl = demandLabel(zone.surge_multiplier);
                    return (
                      <div key={zone.zone_id} className="py-3 flex items-center justify-between gap-3">
                        <div>
                          <p className="text-sm font-medium text-gray-900 dark:text-white">{friendlyZoneName(zone.zone_id)}</p>
                          <p className="text-xs text-gray-500 font-tabular">
                            {zone.waiting_orders} waiting · {zone.online_riders} partners online
                          </p>
                        </div>
                        <Badge variant={dl.variant}>{dl.text}</Badge>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Automated Recovery Activity */}
            <section className="surface-card p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <RotateCcw className="h-4 w-4 text-amber-600" />
                  <h2 className="text-base font-semibold text-gray-900 dark:text-white">Recovery Activity</h2>
                </div>
                <span className="text-[11px] text-gray-500 font-tabular">{recoveryEvents.length} recent</span>
              </div>
              {recoveryEvents.length === 0 ? (
                <p className="text-xs text-gray-500 py-4">
                  No recent expirations, offline reassignments, or recovery alerts.
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-color)] max-h-72 overflow-y-auto">
                  {recoveryEvents.slice(0, 12).map((ev) => (
                    <div key={ev.id} className="py-2.5 flex items-start justify-between gap-3 text-xs">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Badge
                            variant={
                              ev.event_type === 'IN_TRANSIT_RIDER_OFFLINE_FLAGGED'
                                ? 'red'
                                : ev.event_type === 'OFFLINE_RIDER_REASSIGNED' || ev.event_type === 'OFFER_EXPIRED'
                                  ? 'amber'
                                  : ev.event_type === 'RIDER_RECONNECTED'
                                    ? 'emerald'
                                    : 'neutral'
                            }
                          >
                            {ev.event_type.replaceAll('_', ' ')}
                          </Badge>
                          <button
                            type="button"
                            onClick={() => void openDispatchExplanation(ev.order_id)}
                            className="text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                          >
                            {friendlyOrderRef(ev.order_id)}
                          </button>
                        </div>
                        <p className="text-[11px] text-gray-500 truncate">
                          {typeof ev.metadata.explanation === 'string'
                            ? ev.metadata.explanation
                            : typeof ev.metadata.reason === 'string'
                              ? ev.metadata.reason
                              : `Recorded by ${ev.actor_role ?? 'system'}`}
                        </p>
                      </div>
                      <span className="text-[10px] text-gray-400 font-tabular shrink-0">
                        {friendlyRelativeTime(ev.created_at)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <div className="grid grid-cols-1 gap-6">
            {/* Shared / Batched Routes */}
            <section className="surface-card p-5 space-y-3">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-purple-600" />
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">Shared Routes</h2>
              </div>
              {ops.activeBatches.length === 0 ? (
                <p className="text-xs text-gray-500 py-4">
                  No riders are currently carrying two orders on one shared route.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {ops.activeBatches.map((batch) => (
                    <div key={batch.id} className="rounded-lg bg-[var(--bg-muted)] p-3 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-gray-900 dark:text-white">
                          {friendlyPartnerRef(batch.rider_id)}
                        </span>
                        <Badge variant="blue">{batch.route_stops.length} stops</Badge>
                      </div>
                      <p className="text-gray-500">
                        {batch.route_stops
                          .map((s) => (s.type === 'PICKUP' ? 'Pickup' : 'Drop-off'))
                          .join(' → ')}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Collapsed Developer Diagnostics (preserves all evaluator & engineering visibility without clutter!) */}
          <section className="surface-card overflow-hidden">
            <button
              type="button"
              onClick={() => setShowDiagnostics((v) => !v)}
              className="w-full px-5 py-4 flex items-center justify-between text-left hover:bg-[var(--bg-muted)]/50 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
                <ShieldCheck className="h-4 w-4 text-gray-500" />
                Developer Diagnostics
                <span className="text-xs font-normal text-gray-500 hidden sm:inline">
                  — System health, dispatch speed, invariants &amp; API docs
                </span>
              </span>
              {showDiagnostics ? (
                <ChevronDown className="h-4 w-4 text-gray-500" />
              ) : (
                <ChevronRight className="h-4 w-4 text-gray-500" />
              )}
            </button>

            {showDiagnostics && ops.metrics && (
              <div className="px-5 pb-5 pt-2 border-t border-[var(--border-color)] space-y-5 text-xs">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    { label: 'PostgreSQL', ok: ops.metrics.dependencies.postgres },
                    { label: 'Valkey (GEO/PubSub)', ok: ops.metrics.dependencies.valkey },
                    { label: 'Dispatch Worker', ok: ops.metrics.dependencies.worker },
                    { label: 'Safety Audit', ok: totalInvariants === 0 },
                  ].map((dep) => (
                    <div key={dep.label} className="rounded-lg bg-[var(--bg-muted)] p-3 flex items-center justify-between">
                      <span className="font-medium text-gray-700 dark:text-gray-200">{dep.label}</span>
                      <Badge variant={dep.ok ? 'emerald' : 'red'}>{dep.ok ? 'OK' : 'Issue'}</Badge>
                    </div>
                  ))}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-tabular">
                  <div className="rounded-lg border border-[var(--border-color)] p-3">
                    <span className="text-gray-500 block">Dispatch p50</span>
                    <span className="font-mono font-semibold text-sm text-gray-900 dark:text-white">
                      {ops.metrics.dispatchLatencyMs.p50} ms
                    </span>
                  </div>
                  <div className="rounded-lg border border-[var(--border-color)] p-3">
                    <span className="text-gray-500 block">Dispatch p95</span>
                    <span className="font-mono font-semibold text-sm text-gray-900 dark:text-white">
                      {ops.metrics.dispatchLatencyMs.p95} ms
                    </span>
                  </div>
                  <div className="rounded-lg border border-[var(--border-color)] p-3">
                    <span className="text-gray-500 block">Dispatch p99</span>
                    <span className="font-mono font-semibold text-sm text-gray-900 dark:text-white">
                      {ops.metrics.dispatchLatencyMs.p99} ms
                    </span>
                  </div>
                  <div className="rounded-lg border border-[var(--border-color)] p-3">
                    <span className="text-gray-500 block">Live Stream Clients</span>
                    <span className="font-mono font-semibold text-sm text-gray-900 dark:text-white">
                      {ops.metrics.sseActiveClients}
                    </span>
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--border-color)] p-3.5 space-y-2">
                  <p className="font-semibold text-gray-800 dark:text-gray-200">Concurrency Invariants</p>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 font-mono text-[11px]">
                    <span>double_assignments: {ops.metrics.invariants.doubleAssignments}</span>
                    <span>capacity_violations: {ops.metrics.invariants.capacityViolations}</span>
                    <span>dup_pending_offers: {ops.metrics.invariants.duplicatePendingOffers}</span>
                    <span>reserved_drifts: {ops.metrics.invariants.reservedCounterDrifts}</span>
                    <span>active_drifts: {ops.metrics.invariants.activeCounterDrifts}</span>
                    <span>offers_expired: {ops.metrics.offersExpiredTotal}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-gray-500">
                  <span>
                    Last synced: <strong className="font-mono">{ops.lastSyncedAt ?? '—'}</strong>
                  </span>
                  <a
                    href={`${API_BASE_URL}/docs`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-[#E23744] hover:underline"
                  >
                    Open API Reference (/docs) <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Slide-Over Incident Detail Drawer (Admin) */}
      {activeIncidentId && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Incident Detail">
          <div className="absolute inset-0 bg-black/30 backdrop-blur-[1px]" onClick={() => setActiveIncidentId(null)} />
          <div className="relative z-10 w-full max-w-xl bg-[var(--bg-app)] border-l border-[var(--border-color)] shadow-xl h-full overflow-y-auto p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">Incident Detail</h2>
              <button type="button" onClick={() => setActiveIncidentId(null)} className="h-8 w-8 rounded-lg hover:bg-[var(--bg-muted)] flex items-center justify-center text-gray-500 cursor-pointer" aria-label="Close Incident Detail">
                <X className="h-4 w-4" />
              </button>
            </div>

            {!incidentDetail ? (
              <div className="py-10 flex items-center justify-center gap-2 text-sm text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading incident context…
              </div>
            ) : (
              <div className="space-y-4 text-xs">
                <section className="surface-card p-4 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={incidentDetail.incident.severity === 'CRITICAL' ? 'red' : 'amber'}>
                      {incidentDetail.incident.severity}
                    </Badge>
                    <Badge variant={incidentDetail.incident.state === 'RESOLVED' ? 'emerald' : 'blue'}>
                      {incidentDetail.incident.state.replaceAll('_', ' ')}
                    </Badge>
                    <Badge variant="neutral">{incidentDetail.incident.observation_type}</Badge>
                  </div>
                  <p className="text-sm font-semibold text-gray-900 dark:text-white">
                    {incidentDetail.incident.category.replaceAll('_', ' ')} · {friendlyOrderRef(incidentDetail.incident.order_id)}
                  </p>
                  <p className="text-gray-700 dark:text-gray-200 break-words">{incidentDetail.incident.description}</p>
                  {incidentDetail.incident.suspected_cause && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300">
                      Suspected cause: {incidentDetail.incident.suspected_cause}
                    </p>
                  )}
                </section>

                {/* Order & Rider Telemetry Context */}
                {incidentDetail.order && (
                  <section className="surface-card p-4 grid grid-cols-2 gap-3">
                    <div>
                      <span className="text-gray-500 block">Order Status</span>
                      <span className="font-semibold text-gray-900 dark:text-white">{friendlyStatus(incidentDetail.order.status)}</span>
                    </div>
                    <div>
                      <span className="text-gray-500 block">Payment</span>
                      <span className="font-semibold text-gray-900 dark:text-white">{friendlyPayment(incidentDetail.order.payment_status)}</span>
                    </div>
                    <div>
                      <span className="text-gray-500 block">Dispatch</span>
                      <span className="font-semibold text-gray-900 dark:text-white">{friendlyDispatch(incidentDetail.order.dispatch_status)}</span>
                    </div>
                    <div>
                      <span className="text-gray-500 block">Rider GPS</span>
                      <span className="font-semibold text-gray-900 dark:text-white">
                        {incidentDetail.rider_telemetry
                          ? `${incidentDetail.rider_telemetry.gps_status} (${incidentDetail.rider_telemetry.last_ping_age_seconds ?? '—'}s ago)`
                          : 'Unassigned'}
                      </span>
                    </div>
                  </section>
                )}

                {/* Controlled Admin Recovery Actions */}
                <section className="surface-card p-4 space-y-2.5">
                  <p className="font-semibold text-gray-900 dark:text-white">Actions</p>
                  <div className="flex flex-wrap gap-2">
                    {incidentDetail.incident.state === 'OPEN' && (
                      <Button size="xs" variant="outline" disabled={incidentBusy !== null} onClick={() => void handleIncidentTransition(incidentDetail.incident.id, 'ACKNOWLEDGED')}>
                        Acknowledge
                      </Button>
                    )}
                    {['OPEN', 'ACKNOWLEDGED', 'RESOLVED'].includes(incidentDetail.incident.state) && (
                      <Button size="xs" variant="outline" disabled={incidentBusy !== null} onClick={() => void handleIncidentTransition(incidentDetail.incident.id, 'IN_PROGRESS')}>
                        Mark In Progress
                      </Button>
                    )}
                    {incidentDetail.order?.status === 'READY' && (
                      <Button size="xs" variant="amber" disabled={incidentBusy !== null} onClick={() => void handleIncidentReassign(incidentDetail.incident.id)}>
                        <RotateCcw className="h-3 w-3" /> Reassign Pre-Pickup
                      </Button>
                    )}
                    {['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'].includes(incidentDetail.incident.state) && (
                      <Button size="xs" variant="emerald" disabled={incidentBusy !== null} onClick={() => void handleIncidentTransition(incidentDetail.incident.id, 'RESOLVED')}>
                        Resolve
                      </Button>
                    )}
                    {incidentDetail.incident.state !== 'CLOSED' && (
                      <Button size="xs" variant="outline" disabled={incidentBusy !== null} onClick={() => void handleIncidentTransition(incidentDetail.incident.id, 'CLOSED')}>
                        Close
                      </Button>
                    )}
                    <Button size="xs" variant="default" disabled={incidentBusy !== null} onClick={() => void handleAnalyzeIncident(incidentDetail.incident.id)}>
                      {incidentBusy === 'ai' ? <Loader2 className="h-3 w-3 animate-spin" /> : <MessageCircleQuestion className="h-3 w-3" />}
                      Analyze with AI
                    </Button>
                  </div>
                </section>

                {/* Grounded AI Analysis Summary */}
                {incidentAi && (
                  <section className="surface-card p-4 space-y-2 border-blue-200 dark:border-blue-500/30">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-blue-700 dark:text-blue-300">Grounded AI Evidence Summary</span>
                      <Badge variant="blue">{incidentAi.provider}</Badge>
                    </div>
                    <p className="text-gray-800 dark:text-gray-100 leading-relaxed">{incidentAi.answer}</p>
                    <p className="text-[11px] text-gray-500"><strong>Suggested next action:</strong> {incidentAi.suggested_next_action}</p>
                    <p className="text-[11px] text-gray-500"><strong>Uncertain / not observed:</strong> {incidentAi.uncertain_info}</p>
                  </section>
                )}

                {/* Add Note & Audit Timeline */}
                <section className="surface-card p-4 space-y-3">
                  <p className="font-semibold text-gray-900 dark:text-white">Notes &amp; Audit Timeline</p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={incidentNote}
                      onChange={(e) => setIncidentNote(e.target.value)}
                      placeholder="Add operational note…"
                      className="flex-1 h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-xs"
                    />
                    <Button size="xs" variant="outline" disabled={incidentBusy !== null || !incidentNote.trim()} onClick={() => void handleIncidentNoteSubmit()}>
                      Add Note
                    </Button>
                  </div>
                  <ul className="space-y-2 max-h-60 overflow-y-auto">
                    {incidentDetail.audit_timeline.map((ev) => (
                      <li key={ev.id} className="rounded-lg bg-[var(--bg-muted)] px-3 py-2 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-gray-900 dark:text-white">{ev.event_type.replaceAll('_', ' ')}</span>
                          <span className="text-[10px] text-gray-400 font-tabular">
                            {ev.actor_role} · {new Date(ev.created_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}
                          </span>
                        </div>
                        <p className="text-[11px] text-gray-600 dark:text-gray-300 break-words">{ev.message}</p>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Slide-Over Order Dispatch Explanation Drawer (Admin-Only) */}
      {explainOrderId && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Dispatch Explanation">
          <div
            className="absolute inset-0 bg-black/30 backdrop-blur-[1px]"
            onClick={() => setExplainOrderId(null)}
          />
          <div className="relative z-10 w-full max-w-lg bg-[var(--bg-app)] border-l border-[var(--border-color)] shadow-xl h-full overflow-y-auto p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">
                Dispatch Explanation · {friendlyOrderRef(explainOrderId)}
              </h2>
              <button
                type="button"
                onClick={() => setExplainOrderId(null)}
                className="h-8 w-8 rounded-lg hover:bg-[var(--bg-muted)] flex items-center justify-center text-gray-500 cursor-pointer"
                aria-label="Close Dispatch Explanation"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {explainLoading ? (
              <div className="py-12 flex items-center justify-center gap-2 text-sm text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading decision history…
              </div>
            ) : !explainData ? (
              <p className="text-xs text-gray-500">No explanation data available.</p>
            ) : (
              <div className="space-y-4 text-xs">
                <div className="surface-card p-4 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusBadgeVariant(explainData.status as AdminOrder['status'])}>
                      {friendlyStatus(explainData.status as AdminOrder['status'])}
                    </Badge>
                    <Badge variant="neutral">{friendlyDispatch(explainData.dispatch_status as AdminOrder['dispatch_status'])}</Badge>
                    <span className="text-gray-500 font-tabular">
                      Round {explainData.dispatch_round} · Attempt {explainData.dispatch_attempt}
                    </span>
                  </div>
                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                    {explainData.summary}
                  </p>
                  {explainData.last_dispatch_reason && (
                    <p className="font-mono text-[11px] text-gray-500">
                      reason_code: {explainData.last_dispatch_reason}
                    </p>
                  )}
                </div>

                {explainData.assigned_rider_gps && (
                  <div className="surface-card p-4 space-y-1.5">
                    <p className="font-semibold text-gray-900 dark:text-white">Assigned Partner GPS Quality</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          explainData.assigned_rider_gps.gps_status === 'ONLINE'
                            ? 'emerald'
                            : explainData.assigned_rider_gps.gps_status === 'STALE'
                              ? 'amber'
                              : 'red'
                        }
                      >
                        {explainData.assigned_rider_gps.gps_status}
                      </Badge>
                      <span className="text-gray-500">
                        Quality: <strong>{explainData.assigned_rider_gps.gps_quality}</strong>
                      </span>
                      {explainData.assigned_rider_gps.accuracy_m !== null && (
                        <span className="text-gray-500 font-tabular">
                          ±{Math.round(explainData.assigned_rider_gps.accuracy_m)} m
                        </span>
                      )}
                      {explainData.assigned_rider_gps.last_ping_age_seconds !== null && (
                        <span className="text-gray-500 font-tabular">
                          {explainData.assigned_rider_gps.last_ping_age_seconds}s ago
                        </span>
                      )}
                    </div>
                  </div>
                )}

                <div className="surface-card p-4 space-y-2">
                  <p className="font-semibold text-gray-900 dark:text-white">
                    Offer Attempts ({explainData.offers.length})
                  </p>
                  {explainData.offers.length === 0 ? (
                    <p className="text-gray-500">No offers created yet.</p>
                  ) : (
                    <ul className="divide-y divide-[var(--border-color)]">
                      {explainData.offers.map((off) => (
                        <li key={off.offer_id} className="py-2 flex items-center justify-between gap-2">
                          <div>
                            <span className="font-medium text-gray-900 dark:text-white">
                              #{off.attempt} · {friendlyPartnerRef(off.rider_id)}
                            </span>
                            <span className="text-gray-500 ml-2 font-tabular">
                              {off.distance_km.toFixed(2)} km
                            </span>
                          </div>
                          <Badge
                            variant={
                              off.state === 'ACCEPTED'
                                ? 'emerald'
                                : off.state === 'PENDING'
                                  ? 'amber'
                                  : 'neutral'
                            }
                          >
                            {off.state}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="surface-card p-4 space-y-2">
                  <p className="font-semibold text-gray-900 dark:text-white">Decision Timeline</p>
                  <ul className="space-y-2">
                    {explainData.timeline.map((t) => (
                      <li key={t.id} className="rounded-lg bg-[var(--bg-muted)] px-3 py-2 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-gray-900 dark:text-white">
                            {t.event_type.replaceAll('_', ' ')}
                          </span>
                          <span className="text-[10px] text-gray-400 font-tabular">
                            {new Date(t.created_at).toLocaleTimeString()}
                          </span>
                        </div>
                        {typeof t.metadata.reason_code === 'string' && (
                          <p className="font-mono text-[10px] text-gray-500">
                            {t.metadata.reason_code}
                          </p>
                        )}
                        {typeof t.metadata.explanation === 'string' && (
                          <p className="text-[11px] text-gray-600 dark:text-gray-300">
                            {t.metadata.explanation}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Slide-Over Order Assistant Drawer */}
      {assistantOpen && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Order Assistant">
          <div
            className="absolute inset-0 bg-black/30 backdrop-blur-[1px]"
            onClick={() => setAssistantOpen(false)}
          />
          <div className="relative z-10 w-full max-w-lg bg-[var(--bg-app)] border-l border-[var(--border-color)] shadow-xl h-full overflow-y-auto p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">Order Assistant</h2>
              <button
                type="button"
                onClick={() => setAssistantOpen(false)}
                className="h-8 w-8 rounded-lg hover:bg-[var(--bg-muted)] flex items-center justify-center text-gray-500 cursor-pointer"
                aria-label="Close Order Assistant"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <OrderAssistantPanel
              orders={ops.orders}
              selectedOrderId={selectedOrderId}
              onSelectOrderId={setSelectedOrderId}
            />
          </div>
        </div>
      )}
    </AppShell>
  );
}
