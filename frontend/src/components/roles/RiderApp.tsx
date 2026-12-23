import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bike,
  CheckCircle2,
  Clock,
  Inbox,
  MapPin,
  Navigation,
  Power,
  Radio,
  RefreshCw,
  UserCircle2,
  XCircle,
} from 'lucide-react';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DeliveryMap } from '@/components/shared/DeliveryMap';
import { DemoGuideBar } from '@/components/shared/DemoGuideBar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useNowTicker } from '@/hooks/useNowTicker';
import { api, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
  friendlyDisplayName,
  friendlyErrorMessage,
  friendlyOrderRef,
  friendlyStatus,
  statusBadgeVariant,
} from '@/lib/labels';
import { cn, formatCountdown } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { ActorOrder, AuthUser, RiderOfferItem, RiderSummary } from '@/types/api';

type RiderTab = 'online' | 'offers' | 'deliveries' | 'profile';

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
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [locationMode, setLocationMode] = useState<'demo' | 'gps'>('demo');
  const [demoPos, setDemoPos] = useState(() =>
    evalSandbox?.near
      ? {
          lat: Number((evalSandbox.near.lat + 0.0005).toFixed(6)),
          lng: Number((evalSandbox.near.lng + 0.0004).toFixed(6)),
        }
      : { lat: 28.4598, lng: 77.0268 },
  );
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
      // Do not snap simulated demo position backward while a newer local broadcast is active.
      if (sumRes.location && !locInFlightRef.current) {
        setDemoPos({ lat: sumRes.location.lat, lng: sumRes.location.lng });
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
  }, [riderId, onAuthExpired]);

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadAll();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  const sendLocation = useCallback(async () => {
    if (!riderId || locInFlightRef.current) return;
    const gen = ++locGenRef.current;
    locInFlightRef.current = true;
    if (locationMode === 'gps' && 'geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          if (!mountedRef.current || gen !== locGenRef.current) {
            locInFlightRef.current = false;
            return;
          }
          try {
            await api.updateRiderLocation(riderId, {
              lat: Number(pos.coords.latitude.toFixed(6)),
              lng: Number(pos.coords.longitude.toFixed(6)),
            });
            if (mountedRef.current && gen === locGenRef.current) void loadAll();
          } catch (err) {
            if (mountedRef.current && gen === locGenRef.current) {
              setNotice({
                tone: 'err',
                text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Location update failed.',
              });
            }
          } finally {
            locInFlightRef.current = false;
          }
        },
        () => {
          locInFlightRef.current = false;
          if (!mountedRef.current || gen !== locGenRef.current) return;
          setNotice({
            tone: 'err',
            text: 'Location permission denied. Switch to Demo Location (Simulated) to continue testing.',
          });
          setIsBroadcasting(false);
        },
        { enableHighAccuracy: true, timeout: 4500 },
      );
      return;
    }

    const nextLat = Number((demoPosRef.current.lat + (Math.random() - 0.5) * 0.0007).toFixed(6));
    const nextLng = Number((demoPosRef.current.lng + (Math.random() - 0.5) * 0.0007).toFixed(6));
    setDemoPos({ lat: nextLat, lng: nextLng });
    try {
      await api.updateRiderLocation(riderId, { lat: nextLat, lng: nextLng });
      if (mountedRef.current && gen === locGenRef.current) void loadAll();
    } catch (err) {
      if (mountedRef.current && gen === locGenRef.current) {
        setNotice({
          tone: 'err',
          text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Could not update location.',
        });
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

  async function handleAccept(offerId: string) {
    setBusy(`acc-${offerId}`);
    setNotice(null);
    try {
      await api.acceptRiderOffer(riderId, offerId);
      setNotice({ tone: 'ok', text: 'Delivery accepted! Head to the restaurant for pickup.' });
      await loadAll();
      setTab('deliveries');
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not accept delivery.',
      });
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
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not skip delivery.',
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
            ? `${friendlyOrderRef(orderId)} is now On the Way!`
            : `${friendlyOrderRef(orderId)} delivered! Capacity slot freed.`,
      });
      await loadAll();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not update order.',
      });
    } finally {
      setBusy(null);
    }
  }

  const activeDeliveries = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
  const completed = orders.filter((o) => o.status === 'DELIVERED');
  const primary = activeDeliveries[0] ?? null;
  const usedSlots = (summary?.active_count ?? 0) + (summary?.reserved_count ?? 0);
  const cap = summary?.capacity ?? 2;

  const navItems: NavItem[] = [
    { id: 'online', label: 'Go Online', Icon: Radio },
    { id: 'offers', label: 'Available Deliveries', Icon: Inbox, badge: offers.length },
    { id: 'deliveries', label: 'My Deliveries', Icon: Bike, badge: activeDeliveries.length },
    { id: 'profile', label: 'Profile', Icon: UserCircle2 },
  ];

  const pageTitle =
    tab === 'online'
      ? 'Go Online'
      : tab === 'offers'
        ? 'Available Deliveries'
        : tab === 'deliveries'
          ? 'My Deliveries'
          : 'Profile';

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
        <Button size="xs" variant="outline" onClick={() => void loadAll()} aria-label="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Refresh</span>
        </Button>
      }
      subHeader={
        evalSandbox ? (
          <DemoGuideBar
            currentRole="rider"
            sandbox={evalSandbox}
            onSwitch={onSwitchEvalActor}
            activeStepIndex={
              activeDeliveries.length > 0 && offers.length === 0
                ? 4
                : offers.length > 0
                  ? 3
                  : 0
            }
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
            <button type="button" onClick={() => setNotice(null)} className="text-xs font-medium underline cursor-pointer">
              Dismiss
            </button>
          </div>
        )}

        {/* TAB 1: GO ONLINE */}
        {tab === 'online' && (
          <div className="space-y-4">
            <section className="surface-card p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <Badge variant={isBroadcasting && summary?.is_online ? 'emerald' : isBroadcasting ? 'amber' : summary?.is_online ? 'amber' : 'neutral'}>
                    <span
                      className={cn(
                        'h-2 w-2 rounded-full',
                        isBroadcasting && summary?.is_online
                          ? 'bg-emerald-500'
                          : isBroadcasting || summary?.is_online
                            ? 'bg-amber-500'
                            : 'bg-gray-400',
                      )}
                    />
                    {isBroadcasting && summary?.is_online
                      ? 'Online & Ready'
                      : isBroadcasting
                        ? 'Going online…'
                        : summary?.is_online
                          ? 'Pausing (offline soon)'
                          : 'Offline'}
                  </Badge>
                  <h2 className="text-lg font-bold text-gray-900 dark:text-white pt-1">
                    {summary?.is_online
                      ? 'You’re visible for nearby orders'
                      : isBroadcasting
                        ? 'Connecting your location…'
                        : 'Go online to start receiving deliveries'}
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Your location shares every 5 seconds while online. Pausing for 60s sets you offline automatically.
                  </p>
                </div>

                <Button
                  variant={isBroadcasting ? 'danger' : 'emerald'}
                  className="h-11 px-5"
                  onClick={() => setIsBroadcasting((v) => !v)}
                >
                  <Power className="h-4 w-4" />
                  {isBroadcasting ? 'Go Offline' : 'Go Online'}
                </Button>
              </div>

              {/* Location Mode */}
              <div className="rounded-xl bg-[var(--bg-muted)] p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">Location source</p>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {locationMode === 'demo'
                      ? 'Using clearly labelled simulated movement for demo testing'
                      : 'Using your device GPS with browser permission'}
                  </p>
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-color)] p-1">
                  <button
                    type="button"
                    onClick={() => setLocationMode('demo')}
                    className={cn(
                      'px-2.5 py-1 rounded text-xs font-medium cursor-pointer',
                      locationMode === 'demo'
                        ? 'bg-[#FEF2F2] text-[#E23744]'
                        : 'text-gray-600 dark:text-gray-300',
                    )}
                  >
                    Demo Location
                  </button>
                  <button
                    type="button"
                    onClick={() => setLocationMode('gps')}
                    className={cn(
                      'px-2.5 py-1 rounded text-xs font-medium cursor-pointer',
                      locationMode === 'gps'
                        ? 'bg-[#FEF2F2] text-[#E23744]'
                        : 'text-gray-600 dark:text-gray-300',
                    )}
                  >
                    Real GPS
                  </button>
                </div>
              </div>

              {/* Capacity Bar */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-gray-700 dark:text-gray-300">Current load</span>
                  <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                    {usedSlots} of {cap} orders
                  </span>
                </div>
                <div className="h-2 rounded-full bg-[var(--bg-muted)] overflow-hidden">
                  <div
                    className={cn('h-full rounded-full transition-all', usedSlots >= cap ? 'bg-amber-500' : 'bg-emerald-500')}
                    style={{ width: `${Math.min(100, (usedSlots / Math.max(1, cap)) * 100)}%` }}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void sendLocation()}>
                  <Navigation className="h-3.5 w-3.5" /> Update Location Now
                </Button>
                {offers.length > 0 && (
                  <Button size="sm" onClick={() => setTab('offers')}>
                    View {offers.length} New Offer{offers.length > 1 ? 's' : ''}
                  </Button>
                )}
              </div>
            </section>

            <DeliveryMap
              dark={dark}
              className="h-72 w-full"
              defaultCenter={evalSandbox?.near ?? demoPos}
              riderLocation={
                summary?.location
                  ? { lat: summary.location.lat, lng: summary.location.lng, isOnline: summary.is_online }
                  : null
              }
              pickup={primary?.pickup}
              dropoff={primary ? { lat: primary.delivery.lat, lng: primary.delivery.lng } : null}
              routeStops={summary?.active_batch?.route_stops}
            />
          </div>
        )}

        {/* TAB 2: AVAILABLE DELIVERIES */}
        {tab === 'offers' && (
          <div className="space-y-3">
            {offers.length === 0 ? (
              <div className="surface-card p-12 text-center space-y-2">
                <Inbox className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
                  No incoming delivery requests
                </p>
                <p className="text-xs text-gray-500">
                  {summary?.is_online
                    ? 'When a nearby restaurant marks an order ready, it will pop up here with a 30-second timer.'
                    : 'Go Online first so we can send you nearby orders.'}
                </p>
                {!summary?.is_online && (
                  <Button size="sm" onClick={() => setTab('online')}>Go Online</Button>
                )}
              </div>
            ) : (
              offers.map((off) => {
                const sec = off.expires_at ? formatCountdown(off.expires_at, nowMs) : null;
                return (
                  <article key={off.offer_id} className="surface-card p-5 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h3 className="text-base font-semibold text-gray-900 dark:text-white">
                          {friendlyOrderRef(off.order_id)}
                        </h3>
                        <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 flex items-center gap-1">
                          <MapPin className="h-3.5 w-3.5" />
                          {off.distance_km !== undefined
                            ? `${off.distance_km.toFixed(1)} km away from your current spot`
                            : 'Nearby pickup'}
                        </p>
                      </div>
                      {sec !== null && (
                        <Badge variant={sec <= 7 ? 'red' : 'amber'}>
                          <Clock className="h-3 w-3" />
                          <span className="font-tabular">{sec > 0 ? `${sec}s left` : 'Expiring…'}</span>
                        </Badge>
                      )}
                    </div>

                    {sec !== null && (
                      <div className="h-1.5 rounded-full bg-[var(--bg-muted)] overflow-hidden">
                        <div
                          className={cn('h-full transition-all', sec <= 7 ? 'bg-red-500' : 'bg-amber-500')}
                          style={{ width: `${Math.min(100, (sec / 30) * 100)}%` }}
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        variant="emerald"
                        disabled={busy !== null}
                        onClick={() => void handleAccept(off.offer_id)}
                      >
                        <CheckCircle2 className="h-4 w-4" /> Accept Delivery
                      </Button>
                      <Button
                        variant="danger"
                        disabled={busy !== null}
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

        {/* TAB 3: MY DELIVERIES */}
        {tab === 'deliveries' && (
          <div className="space-y-4">
            {summary && (
              <div className="surface-card px-4 py-3 flex items-center justify-between text-xs">
                <span className="text-gray-500 dark:text-gray-400">Current load</span>
                <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                  {summary.active_count + summary.reserved_count} of {summary.capacity} orders
                </span>
              </div>
            )}
            {summary?.active_batch && (
              <div className="rounded-xl bg-blue-50 dark:bg-blue-500/10 border border-blue-200 dark:border-blue-500/30 px-4 py-3 text-xs text-blue-800 dark:text-blue-200">
                <strong>Shared route active:</strong> You’re carrying 2 compatible orders together ({summary.active_batch.route_stops.length} stops).
              </div>
            )}

            {activeDeliveries.length === 0 ? (
              <div className="surface-card p-10 text-center space-y-2">
                <Bike className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No active deliveries</p>
                <p className="text-xs text-gray-500">Accept an order from Available Deliveries to begin.</p>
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
                  {activeDeliveries.map((ord) => (
                    <article key={ord.id} className="surface-card p-4 space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                              {friendlyDisplayName(ord.restaurant_name)}
                            </h3>
                            <Badge variant={statusBadgeVariant(ord.status)}>
                              {friendlyStatus(ord.status)}
                            </Badge>
                          </div>
                          <p className="text-xs text-gray-500 mt-0.5">
                            {friendlyOrderRef(ord.id)} · {friendlyCurrency(ord.total, ord.currency)}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--border-color)]">
                        {ord.status === 'READY' && (
                          <Button
                            size="sm"
                            className="flex-1"
                            disabled={busy === `ord-${ord.id}`}
                            onClick={() => void handleStatus(ord.id, 'PICKED_UP')}
                          >
                            Picked Up — Start Trip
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
                            <CheckCircle2 className="h-4 w-4" /> Complete Delivery
                          </Button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              </>
            )}

            {completed.length > 0 && (
              <div className="surface-card p-4 space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Completed ({completed.length})
                </h3>
                <div className="divide-y divide-[var(--border-color)]">
                  {completed.slice(0, 10).map((ord) => (
                    <div key={ord.id} className="py-2 flex items-center justify-between text-xs">
                      <span className="font-medium text-gray-800 dark:text-gray-200">
                        {friendlyOrderRef(ord.id)} · {friendlyDisplayName(ord.restaurant_name)}
                      </span>
                      <Badge variant="emerald">Delivered</Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: PROFILE */}
        {tab === 'profile' && (
          <div className="max-w-lg mx-auto surface-card p-6 space-y-4">
            <div className="flex items-center gap-3">
              <div className="h-12 w-12 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center text-lg font-bold">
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
                  {summary?.is_online ? 'Online' : 'Offline'}
                </span>
              </div>
              <div className="rounded-lg bg-[var(--bg-muted)] p-3">
                <span className="text-gray-500 block">Completed deliveries</span>
                <span className="font-semibold text-gray-900 dark:text-white font-tabular">
                  {completed.length}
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
    </AppShell>
  );
}
