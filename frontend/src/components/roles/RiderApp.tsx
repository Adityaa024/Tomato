import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Bike,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  History,
  Inbox,
  Loader2,
  LocateFixed,
  MapPin,
  Navigation,
  PauseCircle,
  PlayCircle,
  Power,
  RefreshCw,
  Route,
  Search,
  TrendingUp,
  UserCircle2,
  Volume2,
  VolumeX,
  XCircle,
} from 'lucide-react';
import {
  DailyBarChart,
  DurationTrendChart,
  formatDurationCompact,
  OfferBreakdownChart,
} from '@/components/shared/AnalyticsCharts';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DeliveryMap } from '@/components/shared/DeliveryMap';
import { DemoGuideBar } from '@/components/shared/DemoGuideBar';
import { IncidentReportModal } from '@/components/shared/IncidentPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useNowTicker } from '@/hooks/useNowTicker';
import { api, ApiError } from '@/lib/api';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import {
  friendlyCurrency,
  friendlyDisplayName,
  friendlyErrorMessage,
  friendlyEtaText,
  friendlyOrderRef,
  friendlyStatus,
  statusBadgeVariant,
} from '@/lib/labels';
import { cn, estimateOrderEtaSeconds, formatCountdown, haversineKm } from '@/lib/utils';
import type {
  ActorOrder,
  AuthUser,
  DatePreset,
  RiderHistoryItem,
  RiderHotspotItem,
  RiderOfferItem,
  RiderPerformanceResponse,
  RiderSummary,
} from '@/types/api';

type RiderTab = 'online' | 'offers' | 'deliveries' | 'history' | 'profile';
type HistoryFilter = 'all' | 'delivered' | 'batched' | 'cancelled' | 'reassigned';

const DEMO_CITIES = [
  { label: 'Central Delhi', lat: 28.6145, lng: 77.2095 },
  { label: 'Gurugram', lat: 28.4598, lng: 77.0268 },
  { label: 'Bengaluru', lat: 12.9716, lng: 77.5946 },
  { label: 'Mumbai', lat: 19.076, lng: 72.8777 },
  { label: 'Hyderabad', lat: 17.385, lng: 78.4867 },
] as const;

function playOfferAlert(soundEnabled: boolean) {
  if (!soundEnabled) return;
  try {
    if (
      'vibrate' in navigator &&
      (!('userActivation' in navigator) || navigator.userActivation.hasBeenActive)
    ) {
      navigator.vibrate([120, 60, 120]);
    }
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
      window.setTimeout(() => void ctx.close().catch(() => {}), 500);
    }
  } catch {
    // Browser autoplay or vibration policy blocked alert — safe no-op.
  }
}

function formatDurationShort(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function googleMapsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
}

interface RiderAppProps {
  user: AuthUser;
  dark: boolean;
  onToggleTheme: () => void;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function RiderApp({
  user,
  dark,
  onToggleTheme,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: RiderAppProps) {
  const riderId = user.rider_id ?? '';
  const [tab, setTab] = useState<RiderTab>('online');
  const [summary, setSummary] = useState<RiderSummary | null>(null);
  const [offers, setOffers] = useState<RiderOfferItem[]>([]);
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [historyItems, setHistoryItems] = useState<RiderHistoryItem[]>([]);
  const [historyStats, setHistoryStats] = useState<{
    completed_count: number;
    batched_count: number;
    cancelled_count: number;
    avg_delivery_seconds: number | null;
  }>({ completed_count: 0, batched_count: 0, cancelled_count: 0, avg_delivery_seconds: null });
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');
  const [historySearch, setHistorySearch] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPagination, setHistoryPagination] = useState({
    page: 1,
    limit: 15,
    total: 0,
    total_pages: 1,
    has_more: false,
  });
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [activityView, setActivityView] = useState<'performance' | 'history'>('performance');
  const [rangePreset, setRangePreset] = useState<DatePreset>('7d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [perfData, setPerfData] = useState<RiderPerformanceResponse | null>(null);
  const [loadingPerf, setLoadingPerf] = useState(false);
  const [hotspots, setHotspots] = useState<RiderHotspotItem[]>([]);
  const [reportOrderId, setReportOrderId] = useState<string | null>(null);
  const [hotspotsAvailable, setHotspotsAvailable] = useState(true);
  const [hotspotsUpdatedAt, setHotspotsUpdatedAt] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [soundAlerts, setSoundAlerts] = useState(true);
  const seenOfferIdsRef = useRef<Set<string>>(new Set());
  const offersSeededRef = useRef(false);

  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [locationMode, setLocationMode] = useState<'demo' | 'gps'>('demo');
  // Never silently substitute Gurugram when rider already has a backend/sandbox location.
  // Default demo spot matches newly registered restaurants (Central Delhi).
  const [demoPos, setDemoPos] = useState<{ lat: number; lng: number } | null>(() =>
    evalSandbox?.near
      ? {
          lat: Number((evalSandbox.near.lat + 0.0005).toFixed(6)),
          lng: Number((evalSandbox.near.lng + 0.0004).toFixed(6)),
        }
      : null,
  );
  const [customLat, setCustomLat] = useState('');
  const [customLng, setCustomLng] = useState('');
  const [showCustomCoords, setShowCustomCoords] = useState(false);
  const [lastPingMeta, setLastPingMeta] = useState<{
    atMs: number;
    accuracyM: number | null;
    mode: 'demo' | 'gps';
  } | null>(null);

  const demoPosRef = useRef(demoPos);
  demoPosRef.current = demoPos;
  const locInFlightRef = useRef(false);
  const locGenRef = useRef(0);
  const mountedRef = useRef(true);
  const nowMs = useNowTicker(1000);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      locGenRef.current += 1;
    };
  }, []);

  const loadAll = useCallback(async () => {
    if (!riderId) return;
    try {
      const [sumRes, offRes, ordRes] = await Promise.all([
        api.getRiderSummary(riderId),
        api.getRiderOffers(riderId),
        api.listMyOrders(50),
      ]);
      if (!mountedRef.current) return;
      setSummary(sumRes);
      setOffers(offRes.offers);
      setOrders(ordRes.orders);

      // Alert only on genuinely new unexpired offers (skip chime on initial mount snapshot).
      const isInitialSnapshot = seenOfferIdsRef.current.size === 0 && !offersSeededRef.current;
      for (const off of offRes.offers) {
        if (!seenOfferIdsRef.current.has(off.offer_id)) {
          seenOfferIdsRef.current.add(off.offer_id);
          if (!isInitialSnapshot) {
            playOfferAlert(soundAlerts);
          }
        }
      }
      offersSeededRef.current = true;

      if (!locInFlightRef.current) {
        if (sumRes.location) {
          setDemoPos((prev) => prev ?? { lat: sumRes.location!.lat, lng: sumRes.location!.lng });
        } else if (!evalSandbox?.near) {
          // Explicit default matching newly registered restaurants (Central Delhi)
          setDemoPos((prev) => prev ?? { lat: DEMO_CITIES[0].lat, lng: DEMO_CITIES[0].lng });
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not refresh delivery status.',
      });
    }
  }, [riderId, evalSandbox?.near, soundAlerts, onAuthExpired]);

  const loadHistory = useCallback(async () => {
    if (!riderId) return;
    if (rangePreset === 'custom' && (!customFrom || !customTo)) return;
    setLoadingHistory(true);
    try {
      const res = await api.getRiderHistory(riderId, {
        filter: historyFilter,
        search: historySearch.trim() || undefined,
        page: historyPage,
        limit: 15,
        preset: rangePreset,
        from: rangePreset === 'custom' ? customFrom : undefined,
        to: rangePreset === 'custom' ? customTo : undefined,
      });
      if (!mountedRef.current) return;
      setHistoryItems(res.items);
      setHistoryStats(res.stats);
      if (res.pagination) setHistoryPagination(res.pagination);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not load delivery history.',
      });
    } finally {
      if (mountedRef.current) setLoadingHistory(false);
    }
  }, [riderId, historyFilter, historySearch, historyPage, rangePreset, customFrom, customTo, onAuthExpired]);

  const loadPerformance = useCallback(async () => {
    if (!riderId) return;
    if (rangePreset === 'custom' && (!customFrom || !customTo)) return;
    setLoadingPerf(true);
    try {
      const res = await api.getRiderPerformance(riderId, {
        preset: rangePreset,
        from: rangePreset === 'custom' ? customFrom : undefined,
        to: rangePreset === 'custom' ? customTo : undefined,
        tz: 'Asia/Kolkata',
      });
      if (mountedRef.current) setPerfData(res);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not load performance analytics.',
      });
    } finally {
      if (mountedRef.current) setLoadingPerf(false);
    }
  }, [riderId, rangePreset, customFrom, customTo, onAuthExpired]);

  useEffect(() => {
    if (tab === 'history') {
      if (activityView === 'performance') void loadPerformance();
      else void loadHistory();
    }
  }, [tab, activityView, loadPerformance, loadHistory]);

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadAll();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  const loadHotspots = useCallback(async () => {
    if (!riderId) return;
    try {
      const res = await api.getRiderHotspots(riderId);
      if (!mountedRef.current) return;
      setHotspots(res.hotspots);
      setHotspotsAvailable(res.location_available);
      setHotspotsUpdatedAt(res.generated_at);
    } catch {
      // Non-fatal advisory section
    }
  }, [riderId]);

  useEffect(() => {
    if (tab !== 'online') return;
    void loadHotspots();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadHotspots();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [tab, loadHotspots]);

  const sendLocation = useCallback(async () => {
    if (!riderId || locInFlightRef.current) return;
    const gen = ++locGenRef.current;
    locInFlightRef.current = true;

    if (locationMode === 'gps') {
      if (!('geolocation' in navigator)) {
        locInFlightRef.current = false;
        setGpsError('Your browser does not support Real GPS. Switch to Demo GPS to continue testing.');
        setIsBroadcasting(false);
        return;
      }
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          if (!mountedRef.current || gen !== locGenRef.current) {
            locInFlightRef.current = false;
            return;
          }
          try {
            const acc = Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : undefined;
            const spd =
              pos.coords.speed !== null && Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0
                ? Number(pos.coords.speed.toFixed(2))
                : undefined;
            const hdg =
              pos.coords.heading !== null && Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0
                ? Number(pos.coords.heading.toFixed(1))
                : undefined;
            await api.updateRiderLocation(riderId, {
              lat: Number(pos.coords.latitude.toFixed(6)),
              lng: Number(pos.coords.longitude.toFixed(6)),
              accuracy_m: acc,
              speed_mps: spd,
              heading: hdg,
            });
            if (mountedRef.current && gen === locGenRef.current) {
              setGpsError(null);
              setLastPingMeta({ atMs: Date.now(), accuracyM: acc ?? null, mode: 'gps' });
              void loadAll();
            }
          } catch (err) {
            if (mountedRef.current && gen === locGenRef.current) {
              setGpsError(
                err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Network error sending GPS location.',
              );
            }
          } finally {
            locInFlightRef.current = false;
          }
        },
        (geoErr) => {
          locInFlightRef.current = false;
          if (!mountedRef.current || gen !== locGenRef.current) return;
          const msg =
            geoErr.code === 1
              ? 'Location permission denied. Allow browser location access or switch to Demo GPS.'
              : geoErr.code === 2
                ? 'GPS signal unavailable. Move outdoors or switch to Demo GPS.'
                : 'GPS request timed out. Retrying or switch to Demo GPS.';
          setGpsError(msg);
          if (geoErr.code === 1) setIsBroadcasting(false);
        },
        { enableHighAccuracy: true, timeout: 4500, maximumAge: 0 },
      );
      return;
    }

    // Demo GPS mode — explicitly simulated movement starting from resolved/chosen demo spot
    const base = demoPosRef.current ?? { lat: DEMO_CITIES[0].lat, lng: DEMO_CITIES[0].lng };
    const nextLat = Number((base.lat + (Math.random() - 0.5) * 0.0006).toFixed(6));
    const nextLng = Number((base.lng + (Math.random() - 0.5) * 0.0006).toFixed(6));
    setDemoPos({ lat: nextLat, lng: nextLng });
    try {
      await api.updateRiderLocation(riderId, { lat: nextLat, lng: nextLng, accuracy_m: 12 });
      if (mountedRef.current && gen === locGenRef.current) {
        setGpsError(null);
        setLastPingMeta({ atMs: Date.now(), accuracyM: 12, mode: 'demo' });
        void loadAll();
      }
    } catch (err) {
      if (mountedRef.current && gen === locGenRef.current) {
        setGpsError(
          err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not send location update.',
        );
      }
    } finally {
      locInFlightRef.current = false;
    }
  }, [riderId, locationMode, loadAll]);

  useEffect(() => {
    locGenRef.current += 1;
    locInFlightRef.current = false;
    if (!isBroadcasting) return;
    void sendLocation();
    const id = window.setInterval(() => void sendLocation(), 5000);
    return () => {
      locGenRef.current += 1;
      locInFlightRef.current = false;
      window.clearInterval(id);
    };
  }, [isBroadcasting, sendLocation]);

  async function handleToggleAvailability(nextAccepting: boolean) {
    setBusy('avail');
    setNotice(null);
    try {
      const res = await api.setRiderAvailability(riderId, nextAccepting);
      setNotice({
        tone: 'ok',
        text: nextAccepting
          ? res.woken_orders > 0
            ? `Back available! Checking ${res.woken_orders} waiting order(s) nearby.`
            : 'You’re now available for new delivery requests.'
          : 'New offers paused. Your live tracking and active deliveries continue normally.',
      });
      await loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not update availability.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleAccept(offerId: string) {
    setBusy(`acc-${offerId}`);
    setNotice(null);
    try {
      await api.acceptRiderOffer(riderId, offerId);
      setNotice({ tone: 'ok', text: 'Delivery accepted! Follow the steps in My Deliveries.' });
      await loadAll();
      setTab('deliveries');
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not accept delivery.',
      });
      await loadAll();
    } finally {
      setBusy(null);
    }
  }

  async function handleDecline(offerId: string) {
    setBusy(`dec-${offerId}`);
    setNotice(null);
    try {
      await api.declineRiderOffer(riderId, offerId);
      setNotice({ tone: 'ok', text: 'Request skipped — offered to the next nearby partner.' });
      await loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not skip delivery.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleStatus(orderId: string, status: 'PICKED_UP' | 'DELIVERED') {
    setBusy(`ord-${orderId}`);
    setNotice(null);
    try {
      await api.updateOrderStatus(orderId, status);
      setNotice({
        tone: 'ok',
        text:
          status === 'PICKED_UP'
            ? `${friendlyOrderRef(orderId)} picked up — head to the customer drop-off.`
            : `${friendlyOrderRef(orderId)} delivered! Capacity slot freed.`,
      });
      await loadAll();
      if (status === 'DELIVERED' && tab === 'history') void loadHistory();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not update order.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function applyDemoSpot(lat: number, lng: number, label: string) {
    setDemoPos({ lat, lng });
    setGpsError(null);
    if (isBroadcasting) {
      setBusy('manual-loc');
      try {
        await api.updateRiderLocation(riderId, { lat, lng, accuracy_m: 12 });
        setLastPingMeta({ atMs: Date.now(), accuracyM: 12, mode: 'demo' });
        setNotice({ tone: 'ok', text: `Demo GPS moved to ${label}.` });
        await loadAll();
      } catch (err) {
        setGpsError(err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not move demo location.');
      } finally {
        setBusy(null);
      }
    } else {
      setNotice({ tone: 'ok', text: `Demo starting spot set to ${label}. Tap Go Online to broadcast.` });
    }
  }

  const activeDeliveries = useMemo(
    () => orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED'),
    [orders],
  );
  const used = summary ? summary.active_count + summary.reserved_count : activeDeliveries.length;
  const cap = summary?.capacity ?? 2;
  const acceptingOffers = summary?.accepting_offers !== false;
  const primary = activeDeliveries[0] ?? null;

  const freshnessSec = lastPingMeta
    ? Math.max(0, Math.round((nowMs - lastPingMeta.atMs) / 1000))
    : (summary?.last_ping_age_seconds ?? null);
  const accuracyDisplay = lastPingMeta?.accuracyM ?? summary?.accuracy_m ?? null;

  const navItems: NavItem[] = [
    { id: 'online', label: 'Go Online', Icon: Power },
    { id: 'offers', label: 'Deliveries', Icon: Inbox, badge: offers.length },
    { id: 'deliveries', label: 'My Deliveries', Icon: Bike, badge: activeDeliveries.length },
    { id: 'history', label: 'Activity', Icon: BarChart3 },
    { id: 'profile', label: 'Profile', Icon: UserCircle2 },
  ];

  const pageTitle =
    tab === 'online'
      ? 'Availability'
      : tab === 'offers'
        ? 'Requests'
        : tab === 'deliveries'
          ? 'Active Deliveries'
          : tab === 'history'
            ? 'Activity'
            : 'Profile';

  const statusBadge = (() => {
    if (isBroadcasting && summary?.is_online) {
      return acceptingOffers
        ? { variant: 'emerald' as const, dot: 'bg-emerald-500', text: 'Online · Available' }
        : { variant: 'amber' as const, dot: 'bg-amber-500', text: 'On Break · Offers Paused' };
    }
    if (isBroadcasting) return { variant: 'amber' as const, dot: 'bg-amber-500', text: 'Going online…' };
    if (summary?.is_online) return { variant: 'amber' as const, dot: 'bg-amber-500', text: 'Pausing (offline in <60s)' };
    return { variant: 'neutral' as const, dot: 'bg-gray-400', text: 'Offline' };
  })();

  const activeMapCenter =
    evalSandbox?.near ??
    summary?.location ??
    demoPos ?? { lat: DEMO_CITIES[0].lat, lng: DEMO_CITIES[0].lng };

  return (
    <AppShell
      user={user}
      roleTitle="Delivery Partner"
      pageTitle={pageTitle}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => setTab(id as RiderTab)}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={onSwitchEvalActor}
      onSignOut={onSignOut}
      headerRight={
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSoundAlerts((v) => !v)}
            className="h-8 w-8 rounded-lg border border-[var(--border-color)] flex items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-[var(--bg-muted)] cursor-pointer"
            aria-label={soundAlerts ? 'Mute offer alerts' : 'Enable offer alerts'}
            title={soundAlerts ? 'Offer sound/vibration ON' : 'Offer sound/vibration OFF'}
          >
            {soundAlerts ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5 text-gray-400" />}
          </button>
          <Button size="xs" variant="outline" onClick={() => void loadAll()} aria-label="Refresh">
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
        </div>
      }
      subHeader={
        evalSandbox ? (
          <DemoGuideBar
            currentRole="rider"
            sandbox={evalSandbox}
            onSwitch={onSwitchEvalActor}
            activeStepIndex={activeDeliveries.length > 0 && offers.length === 0 ? 4 : offers.length > 0 ? 3 : 0}
          />
        ) : undefined
      }
    >
      <div className="max-w-3xl mx-auto space-y-4">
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
            <button type="button" onClick={() => setNotice(null)} className="text-xs font-medium underline cursor-pointer shrink-0">
              Dismiss
            </button>
          </div>
        )}

        {/* TAB 1: GO ONLINE & GPS CONTROLS */}
        {tab === 'online' && (
          <div className="space-y-4">
            <section className="surface-card p-5 sm:p-6 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusBadge.variant}>
                      <span className={cn('h-2 w-2 rounded-full', statusBadge.dot)} />
                      {statusBadge.text}
                    </Badge>
                    {locationMode === 'demo' && (
                      <Badge variant="amber">SIMULATED GPS</Badge>
                    )}
                  </div>
                  <h2 className="text-lg font-bold text-gray-900 dark:text-white pt-0.5">
                    {isBroadcasting && summary?.is_online
                      ? acceptingOffers
                        ? 'Ready for nearby delivery requests'
                        : 'On break — new requests paused'
                      : isBroadcasting
                        ? 'Connecting your live location…'
                        : 'Go online to start delivering'}
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Location updates every 5 seconds. Pausing pings for 60s marks you offline automatically without cancelling picked-up orders.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    variant={isBroadcasting ? 'danger' : 'emerald'}
                    className="h-11 px-5"
                    onClick={() => setIsBroadcasting((v) => !v)}
                  >
                    <Power className="h-4 w-4" />
                    {isBroadcasting ? 'Go Offline' : 'Go Online'}
                  </Button>
                </div>
              </div>

              {/* Break Mode Control (Pause / Resume New Offers without stopping GPS or deliveries) */}
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-muted)]/60 p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                    {acceptingOffers ? 'Accepting new requests' : 'New requests paused (break mode)'}
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {acceptingOffers
                      ? 'Pause new offers anytime while finishing current deliveries.'
                      : 'Live tracking and existing deliveries continue uninterrupted.'}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant={acceptingOffers ? 'outline' : 'emerald'}
                  disabled={busy === 'avail'}
                  onClick={() => void handleToggleAvailability(!acceptingOffers)}
                >
                  {acceptingOffers ? (
                    <>
                      <PauseCircle className="h-4 w-4" /> Pause New Offers
                    </>
                  ) : (
                    <>
                      <PlayCircle className="h-4 w-4" /> Resume Availability
                    </>
                  )}
                </Button>
              </div>

              {/* Real GPS vs Demo GPS Selector */}
              <div className="rounded-xl bg-[var(--bg-muted)] p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-gray-900 dark:text-white">Location source</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {locationMode === 'gps'
                        ? 'Using your device’s real GPS sensor (permission required).'
                        : 'Simulated location for testing — pick your demo city below.'}
                    </p>
                  </div>
                  <div className="inline-flex rounded-lg bg-[var(--bg-surface)] border border-[var(--border-color)] p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setLocationMode('gps');
                        setGpsError(null);
                      }}
                      className={cn(
                        'px-3 py-1.5 rounded-md font-medium cursor-pointer transition-colors',
                        locationMode === 'gps'
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : 'text-gray-600 dark:text-gray-300',
                      )}
                    >
                      Real GPS
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLocationMode('demo');
                        setGpsError(null);
                      }}
                      className={cn(
                        'px-3 py-1.5 rounded-md font-medium cursor-pointer transition-colors',
                        locationMode === 'demo'
                          ? 'bg-amber-50 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200'
                          : 'text-gray-600 dark:text-gray-300',
                      )}
                    >
                      Demo GPS
                    </button>
                  </div>
                </div>

                {/* Live Telemetry Row */}
                <div className="grid grid-cols-3 gap-2 text-xs">
                  <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-color)] p-2">
                    <span className="text-[10px] text-gray-500 block">Accuracy</span>
                    <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                      {accuracyDisplay !== null ? `±${Math.round(accuracyDisplay)} m` : '—'}
                    </span>
                  </div>
                  <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-color)] p-2">
                    <span className="text-[10px] text-gray-500 block">Last update</span>
                    <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                      {freshnessSec !== null ? `${freshnessSec}s ago` : 'Not sent'}
                    </span>
                  </div>
                  <div className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-color)] p-2">
                    <span className="text-[10px] text-gray-500 block">Freshness</span>
                    <span
                      className={cn(
                        'font-semibold',
                        freshnessSec === null
                          ? 'text-gray-500'
                          : freshnessSec <= 15
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : freshnessSec <= 60
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-red-600 dark:text-red-400',
                      )}
                    >
                      {freshnessSec === null ? 'Waiting' : freshnessSec <= 15 ? 'Live' : freshnessSec <= 60 ? 'Aging' : 'Stale'}
                    </span>
                  </div>
                </div>

                {gpsError && (
                  <div className="rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    <span>{gpsError}</span>
                  </div>
                )}

                {/* Demo City Picker (prevents standalone silent Gurugram mismatch!) */}
                {locationMode === 'demo' && !evalSandbox && (
                  <div className="space-y-2 pt-1 border-t border-[var(--border-color)]">
                    <p className="text-[11px] font-medium text-gray-600 dark:text-gray-300">
                      Demo starting city (choose the same city as the restaurant):
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {DEMO_CITIES.map((city) => (
                        <button
                          key={city.label}
                          type="button"
                          onClick={() => void applyDemoSpot(city.lat, city.lng, city.label)}
                          className="rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-gray-700 dark:text-gray-200 hover:border-[#E23744] hover:text-[#E23744] cursor-pointer"
                        >
                          {city.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setShowCustomCoords((v) => !v)}
                        className="rounded-full border border-dashed border-[var(--border-color)] px-2.5 py-1 text-[11px] font-medium text-gray-500 hover:text-gray-800 dark:hover:text-white cursor-pointer"
                      >
                        Custom lat/lng
                      </button>
                    </div>
                    {showCustomCoords && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <input
                          type="number"
                          step="0.0001"
                          placeholder="Latitude"
                          value={customLat}
                          onChange={(e) => setCustomLat(e.target.value)}
                          className="w-28 h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-xs font-mono"
                        />
                        <input
                          type="number"
                          step="0.0001"
                          placeholder="Longitude"
                          value={customLng}
                          onChange={(e) => setCustomLng(e.target.value)}
                          className="w-28 h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-xs font-mono"
                        />
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            const la = Number(customLat);
                            const ln = Number(customLng);
                            if (!Number.isFinite(la) || !Number.isFinite(ln) || la < -85 || la > 85 || ln < -180 || ln > 180) {
                              setGpsError('Enter valid latitude (-85 to 85) and longitude (-180 to 180).');
                              return;
                            }
                            void applyDemoSpot(la, ln, `${la.toFixed(4)}, ${ln.toFixed(4)}`);
                          }}
                        >
                          Apply
                        </Button>
                      </div>
                    )}
                  </div>
                )}

              </div>

              {/* Capacity Progress Bar */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-gray-500">Current load</span>
                  <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                    {used} of {cap} orders
                  </span>
                </div>
                <div className="h-2.5 rounded-full bg-[var(--bg-muted)] overflow-hidden">
                  <div
                    className={cn(
                      'h-full rounded-full transition-all',
                      used >= cap ? 'bg-amber-500' : 'bg-emerald-500',
                    )}
                    style={{ width: `${Math.min(100, (used / Math.max(1, cap)) * 100)}%` }}
                  />
                </div>
              </div>

              <Button
                size="sm"
                variant="outline"
                disabled={busy === 'manual-loc' || locInFlightRef.current}
                onClick={() => void sendLocation()}
              >
                <LocateFixed className="h-3.5 w-3.5" /> Update Location Now
              </Button>
            </section>

            {/* Preview Rider Position Map */}
            <DeliveryMap
              dark={dark}
              className="h-60 w-full"
              defaultCenter={activeMapCenter}
              riderLocation={
                summary?.location
                  ? { lat: summary.location.lat, lng: summary.location.lng, isOnline: summary.is_online }
                  : locationMode === 'demo' && demoPos
                    ? { lat: demoPos.lat, lng: demoPos.lng, isOnline: isBroadcasting }
                    : null
              }
              showFollowButton
            />

            {/* Advisory-Only Busy Areas Recommendations */}
            <section className="surface-card p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
                    <TrendingUp className="h-4 w-4 text-[#E23744]" />
                    Busy Areas
                  </h3>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    Advisory only — does not move your GPS or guarantee future earnings.
                  </p>
                </div>
                {hotspotsUpdatedAt && (
                  <span className="text-[10px] text-gray-400 font-tabular shrink-0">
                    Updated {new Date(hotspotsUpdatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                )}
              </div>

              {!hotspotsAvailable ? (
                <p className="text-xs text-gray-500">
                  Send a location update or go online to see nearby busy areas.
                </p>
              ) : hotspots.length === 0 ? (
                <p className="text-xs text-gray-500">
                  No high-demand shortages nearby right now.
                </p>
              ) : (
                <ul className="divide-y divide-[var(--border-color)]">
                  {hotspots.map((spot) => (
                    <li key={spot.zone_id} className="py-2.5 flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-gray-900 dark:text-white">
                            {spot.area_label}
                          </span>
                          <Badge
                            variant={
                              spot.demand_level === 'CRITICAL'
                                ? 'red'
                                : spot.demand_level === 'HIGH'
                                  ? 'amber'
                                  : 'neutral'
                            }
                          >
                            {spot.demand_level === 'CRITICAL'
                              ? 'Rider Shortage'
                              : spot.demand_level === 'HIGH'
                                ? 'High Demand'
                                : 'Busy'}
                          </Badge>
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400">{spot.explanation}</p>
                      </div>
                      <span className="text-xs font-semibold text-gray-700 dark:text-gray-200 font-tabular shrink-0">
                        ~{spot.approx_distance_km.toFixed(1)} km
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}

        {/* TAB 2: INCOMING DELIVERY OFFERS */}
        {tab === 'offers' && (
          <div className="space-y-3">
            {!acceptingOffers && (
              <div className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 px-4 py-3 text-xs text-amber-900 dark:text-amber-200 flex items-center justify-between gap-2">
                <span>New offers are paused (break mode). Resume to receive new requests.</span>
                <Button size="xs" variant="emerald" onClick={() => void handleToggleAvailability(true)}>
                  Resume
                </Button>
              </div>
            )}

            {offers.length === 0 ? (
              <div className="surface-card p-10 text-center space-y-2">
                <Inbox className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No incoming delivery requests</p>
                <p className="text-xs text-gray-500">
                  {summary?.is_online
                    ? acceptingOffers
                      ? 'When a nearby restaurant marks an order ready, it will appear here with a 30-second timer.'
                      : 'Resume availability to receive new requests.'
                    : 'Go Online first so we can send you nearby orders.'}
                </p>
                {!summary?.is_online && (
                  <Button size="sm" onClick={() => setTab('online')}>Go Online</Button>
                )}
              </div>
            ) : (
              offers.map((off) => {
                const sec = off.expires_at ? formatCountdown(off.expires_at, nowMs) : null;
                const expired = sec !== null && sec <= 0;
                return (
                  <article key={off.offer_id} className="surface-card p-5 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-base font-semibold text-gray-900 dark:text-white">
                            {off.restaurant_name ? friendlyDisplayName(off.restaurant_name) : friendlyOrderRef(off.order_id)}
                          </h3>
                          {off.is_batched ? (
                            <Badge variant="blue"><Route className="h-3 w-3" /> Shared Route</Badge>
                          ) : (
                            <Badge variant="neutral">Single Order</Badge>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {friendlyOrderRef(off.order_id)}
                          {off.order_total !== undefined ? ` · ${friendlyCurrency(off.order_total, off.currency)}` : ''}
                        </p>
                      </div>
                      {sec !== null && (
                        <Badge variant={expired ? 'red' : sec <= 7 ? 'red' : 'amber'}>
                          <Clock className="h-3 w-3" />
                          <span className="font-tabular">{expired ? 'Expired' : `${sec}s left`}</span>
                        </Badge>
                      )}
                    </div>

                    {/* Pickup & Dropoff Summary */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 space-y-0.5">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-red-600 dark:text-red-400 block">
                          Pickup
                        </span>
                        <span className="font-medium text-gray-900 dark:text-white block truncate">
                          {off.restaurant_name ? friendlyDisplayName(off.restaurant_name) : 'Restaurant'}
                        </span>
                        <span className="text-gray-500 font-tabular">
                          {off.distance_km !== undefined ? `${off.distance_km.toFixed(1)} km to restaurant` : 'Nearby pickup'}
                        </span>
                      </div>
                      <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 space-y-0.5">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400 block">
                          Drop-off
                        </span>
                        <span className="font-medium text-gray-900 dark:text-white block truncate">
                          {off.dropoff?.address ||
                            (off.dropoff ? `${off.dropoff.lat.toFixed(4)}, ${off.dropoff.lng.toFixed(4)}` : 'Customer location')}
                        </span>
                        <span className="text-gray-500 font-tabular">
                          {off.delivery_distance_km !== undefined ? `${off.delivery_distance_km.toFixed(1)} km trip` : ''}
                          {off.estimated_duration_seconds !== undefined
                            ? ` · ~${Math.max(1, Math.round(off.estimated_duration_seconds / 60))} min`
                            : ''}
                        </span>
                      </div>
                    </div>

                    {off.note && (
                      <div className="rounded-lg bg-blue-50 dark:bg-blue-500/10 border border-blue-200 dark:border-blue-500/30 px-3 py-2 text-xs text-blue-800 dark:text-blue-200">
                        <strong>Note:</strong> {off.note}
                      </div>
                    )}

                    {sec !== null && (
                      <div className="h-1.5 rounded-full bg-[var(--bg-muted)] overflow-hidden">
                        <div
                          className={cn('h-full transition-all', expired || sec <= 7 ? 'bg-red-500' : 'bg-amber-500')}
                          style={{ width: `${Math.max(0, Math.min(100, (sec / 30) * 100))}%` }}
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant="emerald"
                        disabled={busy !== null || expired}
                        onClick={() => void handleAccept(off.offer_id)}
                      >
                        {busy === `acc-${off.offer_id}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                        {expired ? 'Offer Expired' : 'Accept Delivery'}
                      </Button>
                      <Button
                        variant="danger"
                        disabled={busy !== null || expired}
                        onClick={() => void handleDecline(off.offer_id)}
                      >
                        <XCircle className="h-4 w-4" /> Skip
                      </Button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        )}

        {/* TAB 3: ACTIVE DELIVERIES (Guided Journey + Multi-Order Route Sequence) */}
        {tab === 'deliveries' && (
          <div className="space-y-4">
            {summary && (
              <div className="surface-card px-4 py-3 flex items-center justify-between text-xs">
                <span className="text-gray-500 dark:text-gray-400">Current load</span>
                <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                  {used} of {cap} orders
                </span>
              </div>
            )}

            {summary?.active_batch && (
              <div className="surface-card p-4 space-y-2.5 border-blue-200 dark:border-blue-500/30">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-blue-700 dark:text-blue-300 flex items-center gap-1.5">
                    <Route className="h-4 w-4" /> Shared Route Stop Sequence ({summary.active_batch.route_stops.length} stops)
                  </span>
                  <Badge variant="blue">Detour {summary.active_batch.detour_ratio.toFixed(2)}×</Badge>
                </div>
                <ol className="space-y-1.5 text-xs">
                  {summary.active_batch.route_stops.map((stop, idx) => {
                    const ord = orders.find((o) => o.id === stop.order_id);
                    const isPickup = stop.type.toUpperCase() === 'PICKUP';
                    return (
                      <li key={`${stop.order_id}-${stop.type}-${idx}`} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-muted)] px-3 py-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={cn(
                              'h-5 w-5 rounded-full text-[10px] font-bold text-white flex items-center justify-center shrink-0',
                              isPickup ? 'bg-red-500' : 'bg-emerald-600',
                            )}
                          >
                            {idx + 1}
                          </span>
                          <span className="font-semibold text-gray-900 dark:text-white whitespace-nowrap shrink-0">
                            {isPickup ? 'Pickup' : 'Drop-off'}
                          </span>
                          <span className="text-gray-500 truncate">
                            {ord
                              ? `${friendlyOrderRef(ord.id)} · ${isPickup ? friendlyDisplayName(ord.restaurant_name) : ord.delivery.address || friendlyDisplayName(ord.restaurant_name)}`
                              : friendlyOrderRef(stop.order_id)}
                          </span>
                        </div>
                        <a
                          href={googleMapsUrl(stop.lat, stop.lng)}
                          target="_blank"
                          rel="noreferrer"
                          className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-0.5 shrink-0"
                        >
                          Map <ExternalLink className="h-3 w-3" />
                        </a>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}

            {activeDeliveries.length === 0 ? (
              <div className="surface-card p-10 text-center space-y-2">
                <Bike className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No active deliveries</p>
                <p className="text-xs text-gray-500">Accept an order from Deliveries to start your trip.</p>
              </div>
            ) : (
              <>
                <DeliveryMap
                  dark={dark}
                  className="h-64 w-full"
                  pickup={primary?.pickup}
                  dropoff={primary ? { lat: primary.delivery.lat, lng: primary.delivery.lng } : null}
                  riderLocation={
                    summary?.location
                      ? { lat: summary.location.lat, lng: summary.location.lng, isOnline: summary.is_online }
                      : null
                  }
                  routeStops={summary?.active_batch?.route_stops}
                  showFollowButton
                />

                <div className="space-y-3">
                  {activeDeliveries.map((ord) => {
                    const isPickedUp = ord.status === 'PICKED_UP';
                    const targetCoords = isPickedUp ? ord.delivery : ord.pickup;
                    const distToTargetKm = summary?.location
                      ? haversineKm(summary.location.lat, summary.location.lng, targetCoords.lat, targetCoords.lng)
                      : null;
                    const etaSec = estimateOrderEtaSeconds(
                      ord.status,
                      ord.pickup,
                      ord.delivery,
                      summary?.location
                        ? { lat: summary.location.lat, lng: summary.location.lng, isOnline: summary.is_online }
                        : null,
                    );
                    return (
                      <article key={ord.id} className="surface-card p-4 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                                {friendlyDisplayName(ord.restaurant_name)}
                              </h3>
                              <Badge variant={statusBadgeVariant(ord.status)}>
                                {friendlyStatus(ord.status)}
                              </Badge>
                              {ord.batch_id && <Badge variant="blue">Batched</Badge>}
                            </div>
                            <p className="text-xs text-gray-500">
                              {friendlyOrderRef(ord.id)} · {friendlyCurrency(ord.total, ord.currency)}
                              {etaSec !== null ? ` · ETA ${friendlyEtaText(etaSec, ord.status)}` : ''}
                            </p>
                          </div>
                          <a
                            href={googleMapsUrl(targetCoords.lat, targetCoords.lng)}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-color)] px-2.5 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 hover:bg-[var(--bg-muted)] shrink-0"
                          >
                            <Navigation className="h-3.5 w-3.5" /> Navigate
                          </a>
                        </div>

                        <div className="rounded-lg bg-[var(--bg-muted)] p-2.5 text-xs space-y-1">
                          <p className="text-gray-700 dark:text-gray-200 flex items-start gap-1.5">
                            <MapPin className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#E23744]" />
                            <span>
                              <strong>{isPickedUp ? 'Deliver to:' : 'Pick up at:'}</strong>{' '}
                              {isPickedUp
                                ? ord.delivery.address || `${ord.delivery.lat.toFixed(4)}, ${ord.delivery.lng.toFixed(4)}`
                                : `${friendlyDisplayName(ord.restaurant_name)} (${ord.pickup.lat.toFixed(4)}, ${ord.pickup.lng.toFixed(4)})`}
                            </span>
                          </p>
                          {ord.note && (
                            <p className="text-blue-700 dark:text-blue-300 pl-5">
                              <strong>Instructions:</strong> {ord.note}
                            </p>
                          )}
                        </div>

                        {/* Non-blocking proximity warning — never blocks automated/demo completion */}
                        {distToTargetKm !== null && distToTargetKm > 0.5 && (
                          <p className="text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1">
                            <AlertTriangle className="h-3 w-3 shrink-0" />
                            You appear ~{distToTargetKm.toFixed(1)} km from the {isPickedUp ? 'drop-off' : 'restaurant'} — double-check before confirming.
                          </p>
                        )}

                        <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--border-color)]">
                          {ord.status === 'READY' && (
                            <Button
                              size="sm"
                              className="flex-1"
                              disabled={busy === `ord-${ord.id}`}
                              onClick={() => void handleStatus(ord.id, 'PICKED_UP')}
                            >
                              {busy === `ord-${ord.id}` ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                              Confirm Pickup — Start Trip
                            </Button>
                          )}
                          {ord.status === 'PICKED_UP' && (
                            <Button
                              size="sm"
                              variant="emerald"
                              className="flex-1"
                              disabled={busy === `ord-${ord.id}`}
                              onClick={() => void handleStatus(ord.id, 'DELIVERED')}
                            >
                              {busy === `ord-${ord.id}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                              Confirm Delivery
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setReportOrderId(ord.id)}
                          >
                            <AlertTriangle className="h-3.5 w-3.5" /> Issue
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* TAB 4: PERFORMANCE & PAGINATED DELIVERY HISTORY */}
        {tab === 'history' && (
          <div className="space-y-4">
            {/* Sub-view Switcher & Export */}
            <div className="surface-card p-3 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg bg-[var(--bg-muted)] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setActivityView('performance')}
                  className={cn(
                    'px-3 py-1.5 rounded-md font-medium cursor-pointer transition-colors',
                    activityView === 'performance'
                      ? 'bg-[var(--bg-surface)] text-gray-900 dark:text-white shadow-xs'
                      : 'text-gray-500 hover:text-gray-800 dark:hover:text-white',
                  )}
                >
                  Performance
                </button>
                <button
                  type="button"
                  onClick={() => setActivityView('history')}
                  className={cn(
                    'px-3 py-1.5 rounded-md font-medium cursor-pointer transition-colors',
                    activityView === 'history'
                      ? 'bg-[var(--bg-surface)] text-gray-900 dark:text-white shadow-xs'
                      : 'text-gray-500 hover:text-gray-800 dark:hover:text-white',
                  )}
                >
                  Delivery History
                </button>
              </div>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  const params = new URLSearchParams({ preset: rangePreset, tz: 'Asia/Kolkata' });
                  if (rangePreset === 'custom' && customFrom && customTo) {
                    params.set('from', customFrom);
                    params.set('to', customTo);
                  }
                  if (activityView === 'history' && historyFilter !== 'all') {
                    params.set('filter', historyFilter);
                  }
                  const ep =
                    activityView === 'performance'
                      ? `/api/riders/${riderId}/performance/export.csv?${params.toString()}`
                      : `/api/riders/${riderId}/history/export.csv?${params.toString()}`;
                  const fn =
                    activityView === 'performance' ? 'rider-performance.csv' : 'rider-history.csv';
                  void api.downloadCsv(ep, fn).catch(() =>
                    setNotice({ tone: 'err', text: 'Could not export CSV report.' }),
                  );
                }}
              >
                <Download className="h-3.5 w-3.5" /> Export CSV
              </Button>
            </div>

            {/* Shared IST Date Range Filter */}
            <div className="surface-card p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: 'today', label: 'Today' },
                      { id: '7d', label: 'Last 7 days' },
                      { id: '30d', label: 'Last 30 days' },
                      { id: 'custom', label: 'Custom' },
                    ] as const
                  ).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setRangePreset(p.id);
                        setHistoryPage(1);
                      }}
                      className={cn(
                        'rounded-full px-3 py-1 text-xs font-medium border cursor-pointer',
                        rangePreset === p.id
                          ? 'bg-[#FEF2F2] text-[#E23744] border-[#E23744]/30 dark:bg-red-500/15 dark:text-red-300'
                          : 'bg-[var(--bg-surface)] text-gray-600 dark:text-gray-300 border-[var(--border-color)]',
                      )}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] text-gray-400">Timezone: Asia/Kolkata (IST)</span>
              </div>
              {rangePreset === 'custom' && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <input
                    type="date"
                    value={customFrom}
                    onChange={(e) => {
                      setCustomFrom(e.target.value);
                      setHistoryPage(1);
                    }}
                    className="h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2"
                    aria-label="Start date"
                  />
                  <span className="text-gray-400">to</span>
                  <input
                    type="date"
                    value={customTo}
                    onChange={(e) => {
                      setCustomTo(e.target.value);
                      setHistoryPage(1);
                    }}
                    className="h-8 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2"
                    aria-label="End date"
                  />
                </div>
              )}
            </div>

            {activityView === 'performance' ? (
              loadingPerf ? (
                <div className="surface-card p-10 text-center text-sm text-gray-500">
                  Loading performance analytics…
                </div>
              ) : !perfData ? (
                <div className="surface-card p-10 text-center text-sm text-gray-500">
                  Select a valid date range to inspect your performance metrics.
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Backend-computed KPI Grid */}
                  <section className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {[
                      { label: 'Completed Deliveries', value: String(perfData.metrics.completed_deliveries) },
                      {
                        label: 'Offer Acceptance Rate',
                        value:
                          perfData.metrics.acceptance_rate_pct !== null
                            ? `${perfData.metrics.acceptance_rate_pct}%`
                            : 'Not enough data',
                      },
                      {
                        label: 'Online Duration',
                        value:
                          perfData.metrics.online_duration_seconds === 0 && summary?.is_online
                            ? 'Just started'
                            : formatDurationCompact(perfData.metrics.online_duration_seconds),
                      },
                      {
                        label: 'Avg Pickup Time',
                        value: formatDurationCompact(perfData.metrics.avg_pickup_seconds),
                      },
                      {
                        label: 'Avg Delivery Time',
                        value: formatDurationCompact(perfData.metrics.avg_delivery_seconds),
                      },
                      {
                        label: 'Batched Deliveries',
                        value:
                          perfData.metrics.batch_utilization_pct !== null
                            ? `${perfData.metrics.batched_deliveries} (${perfData.metrics.batch_utilization_pct}%)`
                            : String(perfData.metrics.batched_deliveries),
                      },
                    ].map((kpi) => (
                      <div key={kpi.label} className="surface-card p-3.5 space-y-1">
                        <span className="text-[11px] text-gray-500 block">{kpi.label}</span>
                        <span
                          className={cn(
                            'text-base sm:text-lg font-bold font-tabular block',
                            kpi.value === 'Not enough data'
                              ? 'text-gray-400 text-sm font-medium'
                              : 'text-gray-900 dark:text-white',
                          )}
                        >
                          {kpi.value}
                        </span>
                      </div>
                    ))}
                  </section>

                  {/* Cancellation & Reassignment Breakdown */}
                  <section className="surface-card p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <span className="text-gray-500">
                      Cancelled orders: <strong className="text-gray-900 dark:text-white font-tabular">{perfData.metrics.order_cancelled_count}</strong>
                    </span>
                    <span className="text-gray-500">
                      Reassigned pre-pickup: <strong className="text-gray-900 dark:text-white font-tabular">{perfData.metrics.reassigned_count}</strong>
                    </span>
                    <span className="text-gray-500">
                      Accepted / Declined / Expired:{' '}
                      <strong className="text-gray-900 dark:text-white font-tabular">
                        {perfData.metrics.accepted_offers} / {perfData.metrics.declined_offers} / {perfData.metrics.expired_offers}
                      </strong>
                    </span>
                  </section>

                  {/* Real-Data Charts */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <DailyBarChart
                      title="Deliveries Completed by Day"
                      subtitle={`${perfData.range.from} to ${perfData.range.to} (IST)`}
                      data={perfData.daily.map((d) => ({ date: d.date, value: d.completed_deliveries }))}
                    />
                    <DailyBarChart
                      title="Online Activity by Day"
                      subtitle="Durable server-verified session time"
                      colorClass="fill-emerald-500"
                      data={perfData.daily.map((d) => ({ date: d.date, value: d.online_seconds }))}
                      formatValue={(v) => formatDurationCompact(v)}
                    />
                    <OfferBreakdownChart
                      accepted={perfData.metrics.accepted_offers}
                      declined={perfData.metrics.declined_offers}
                      expired={perfData.metrics.expired_offers}
                    />
                    <DurationTrendChart
                      data={perfData.daily.map((d) => ({ date: d.date, value: d.avg_delivery_seconds }))}
                    />
                  </div>

                  {/* Metric Definitions & Fairness Note */}
                  <section className="surface-card p-4 space-y-1.5 text-[11px] text-gray-500">
                    <p className="font-semibold text-gray-700 dark:text-gray-200">How these metrics are calculated</p>
                    <p>• <strong>Online Duration:</strong> {perfData.definitions.online_duration}</p>
                    <p>• <strong>Acceptance Rate:</strong> {perfData.definitions.acceptance_rate}</p>
                    <p>• <strong>Pickup / Delivery Time:</strong> {perfData.definitions.avg_pickup_duration} {perfData.definitions.avg_delivery_duration}</p>
                  </section>
                </div>
              )
            ) : (
              <div className="space-y-4">
                <section className="grid grid-cols-3 gap-3">
                  <div className="surface-card p-3.5 text-center">
                    <span className="text-[11px] text-gray-500 block">Completed</span>
                    <span className="text-xl font-bold text-gray-900 dark:text-white font-tabular">
                      {historyStats.completed_count}
                    </span>
                  </div>
                  <div className="surface-card p-3.5 text-center">
                    <span className="text-[11px] text-gray-500 block">Shared Routes</span>
                    <span className="text-xl font-bold text-blue-600 dark:text-blue-400 font-tabular">
                      {historyStats.batched_count}
                    </span>
                  </div>
                  <div className="surface-card p-3.5 text-center">
                    <span className="text-[11px] text-gray-500 block">Avg Trip</span>
                    <span className="text-sm sm:text-lg font-bold text-emerald-600 dark:text-emerald-400 font-tabular">
                      {formatDurationCompact(historyStats.avg_delivery_seconds)}
                    </span>
                  </div>
                </section>

                <section className="surface-card p-4 space-y-3">
                  <div className="relative">
                    <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={historySearch}
                      onChange={(e) => {
                        setHistorySearch(e.target.value);
                        setHistoryPage(1);
                      }}
                      placeholder="Search by order ID, restaurant, or area…"
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-3 text-sm"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'delivered', label: 'Delivered' },
                        { id: 'batched', label: 'Shared Route' },
                        { id: 'cancelled', label: 'Cancelled' },
                        { id: 'reassigned', label: 'Reassigned' },
                      ] as const
                    ).map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => {
                          setHistoryFilter(chip.id);
                          setHistoryPage(1);
                        }}
                        className={cn(
                          'rounded-full px-3 py-1 text-xs font-medium border cursor-pointer transition-colors',
                          historyFilter === chip.id
                            ? 'bg-[#FEF2F2] text-[#E23744] border-[#E23744]/30 dark:bg-red-500/15 dark:text-red-300'
                            : 'bg-[var(--bg-surface)] text-gray-600 dark:text-gray-300 border-[var(--border-color)]',
                        )}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </section>

                {loadingHistory ? (
                  <div className="surface-card p-8 text-center text-sm text-gray-500">Loading history…</div>
                ) : historyItems.length === 0 ? (
                  <div className="surface-card p-10 text-center space-y-2">
                    <History className="h-8 w-8 text-gray-300 mx-auto" />
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No matching deliveries</p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {historyItems.map((item) => (
                      <article key={item.assignment_id ?? item.id} className="surface-card p-4 flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                              {friendlyDisplayName(item.restaurant_name)}
                            </span>
                            <Badge variant={item.reassigned ? 'amber' : statusBadgeVariant(item.status)}>
                              {item.reassigned ? 'Reassigned' : friendlyStatus(item.status)}
                            </Badge>
                            {item.is_batched && !item.reassigned && <Badge variant="blue">Batched</Badge>}
                          </div>
                          <p className="text-xs text-gray-500 font-tabular">
                            {friendlyOrderRef(item.id)} · {item.distance_km.toFixed(1)} km
                            {item.duration_seconds !== null ? ` · ${formatDurationShort(item.duration_seconds)}` : ''}
                          </p>
                          <p className="text-[11px] text-gray-500 dark:text-gray-400 font-tabular">
                            {item.assigned_at ? `Assigned ${new Date(item.assigned_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}
                            {item.delivered_at ? ` · Done ${new Date(item.delivered_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}
                          </p>
                          {item.delivery_address && (
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                              Drop-off: {item.delivery_address}
                            </p>
                          )}
                        </div>
                        <span className="text-sm font-semibold text-gray-900 dark:text-white font-tabular shrink-0">
                          {friendlyCurrency(item.total, item.currency)}
                        </span>
                      </article>
                    ))}

                    {historyPagination.total_pages > 1 && (
                      <div className="flex items-center justify-between pt-2 text-xs">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={historyPagination.page <= 1}
                          onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                        >
                          Previous
                        </Button>
                        <span className="text-gray-500 font-tabular">
                          Page {historyPagination.page} of {historyPagination.total_pages} ({historyPagination.total} records)
                        </span>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!historyPagination.has_more}
                          onClick={() => setHistoryPage((p) => p + 1)}
                        >
                          Next
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 5: PROFILE */}
        {tab === 'profile' && (
          <div className="max-w-lg mx-auto surface-card p-6 space-y-4">
            <div className="flex items-center gap-3">
              <div className="h-12 w-12 rounded-full bg-blue-50 dark:bg-blue-500/15 text-blue-600 dark:text-blue-300 flex items-center justify-center text-lg font-bold">
                <Bike className="h-6 w-6" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">{friendlyDisplayName(user.name)}</h2>
                <p className="text-xs text-gray-500">Delivery partner · Capacity {cap} orders</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg bg-[var(--bg-muted)] p-3">
                <span className="text-gray-500 block">Status</span>
                <span className="font-semibold text-gray-900 dark:text-white">
                  {statusBadge.text}
                </span>
              </div>
              <div className="rounded-lg bg-[var(--bg-muted)] p-3">
                <span className="text-gray-500 block">Completed deliveries</span>
                <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                  {summary?.completed_deliveries_count ?? historyStats.completed_count}
                </span>
              </div>
            </div>
            <div className="flex items-center justify-between border-t border-[var(--border-color)] pt-4 text-sm">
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
      </div>
      {reportOrderId && (
        <IncidentReportModal
          orderId={reportOrderId}
          role="rider"
          onClose={() => setReportOrderId(null)}
        />
      )}
    </AppShell>
  );
}
