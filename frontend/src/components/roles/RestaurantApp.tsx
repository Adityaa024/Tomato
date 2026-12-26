import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Bike,
  CheckCircle2,
  ChefHat,
  Edit3,
  History,
  Inbox,
  Loader2,
  PackageCheck,
  Plus,
  Power,
  RefreshCw,
  Settings,
  UtensilsCrossed,
  XCircle,
} from 'lucide-react';
import { AddressPicker, type SelectedLocation } from '@/components/shared/AddressPicker';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DemoGuideBar } from '@/components/shared/DemoGuideBar';
import { IncidentReportModal } from '@/components/shared/IncidentPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { API_BASE_URL, api, ApiError } from '@/lib/api';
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
import type { ActorOrder, AuthUser, MarketplaceRestaurant, MenuItemRecord, OrderStatus } from '@/types/api';

type RestTab = 'new' | 'preparing' | 'ready' | 'history' | 'menu' | 'settings';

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
  const restaurantId = user.restaurant_ids?.[0] ?? null;

  const [tab, setTab] = useState<RestTab>('new');
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [reportOrderId, setReportOrderId] = useState<string | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);

  // Menu & Settings state
  const [storeInfo, setStoreInfo] = useState<MarketplaceRestaurant | null>(null);
  const [menuItems, setMenuItems] = useState<MenuItemRecord[]>([]);
  const [menuLoading, setMenuLoading] = useState(false);
  const [editingItem, setEditingItem] = useState<MenuItemRecord | null>(null);
  const [showItemForm, setShowItemForm] = useState(false);
  const [itemName, setItemName] = useState('');
  const [itemDesc, setItemDesc] = useState('');
  const [itemCategory, setItemCategory] = useState('Mains');
  const [itemPrice, setItemPrice] = useState('249');
  const [itemVeg, setItemVeg] = useState(true);
  const [itemPrep, setItemPrep] = useState('15');
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [storeLoc, setStoreLoc] = useState<SelectedLocation | null>(null);
  const [storeRadius, setStoreRadius] = useState('8');
  const [storeFee, setStoreFee] = useState('30');
  const [storeDesc, setStoreDesc] = useState('');

  const mountedRef = useRef(true);

  const loadOrders = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.listMyOrders(80, undefined, signal);
      if (!mountedRef.current || signal?.aborted) return;
      // Defense in depth: strictly verify every returned order belongs to this restaurant owner's IDs.
      const allowed = user.restaurant_ids ? new Set(user.restaurant_ids) : null;
      setOrders(allowed ? res.orders.filter((o) => allowed.has(o.restaurant_id)) : res.orders);
    } catch (err) {
      if (signal?.aborted || !mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Failed to load orders.',
      });
    } finally {
      if (mountedRef.current && !signal?.aborted) setLoading(false);
    }
  }, [onAuthExpired, user.restaurant_ids]);

  const loadMenuAndStore = useCallback(async () => {
    if (!restaurantId) return;
    setMenuLoading(true);
    try {
      const res = await api.getOwnedRestaurantMenu(restaurantId);
      if (!mountedRef.current) return;
      setStoreInfo(res.restaurant);
      setMenuItems(res.menu_items);
      setStoreRadius(String(res.restaurant.service_radius_km));
      setStoreFee(String(res.restaurant.delivery_fee));
      setStoreDesc(res.restaurant.description ?? '');
      setStoreLoc({
        lat: res.restaurant.lat,
        lng: res.restaurant.lng,
        formattedAddress: res.restaurant.address ?? 'Pinned restaurant location',
        city: res.restaurant.city ?? undefined,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) onAuthExpired();
    } finally {
      if (mountedRef.current) setMenuLoading(false);
    }
  }, [restaurantId, onAuthExpired]);

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    void loadOrders(ctrl.signal);
    void loadMenuAndStore();

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadOrders();
    }, 10_000);

    return () => {
      mountedRef.current = false;
      ctrl.abort();
      window.clearInterval(timer);
    };
  }, [loadOrders, loadMenuAndStore]);

  // Scoped restaurant SSE stream (strictly for this restaurantId!)
  useEffect(() => {
    if (!restaurantId) return;
    let closed = false;
    let es: EventSource | null = null;
    let retryTimer: number | null = null;

    const connect = async () => {
      try {
        const { ticket } = await api.createRestaurantOrdersTicket(restaurantId);
        if (closed) return;
        const url = `${API_BASE_URL}/api/restaurants/${restaurantId}/orders/stream?ticket=${encodeURIComponent(ticket)}`;
        es = new EventSource(url);
        es.addEventListener('connected', () => {
          if (!closed) setLiveConnected(true);
        });
        es.addEventListener('order_created', () => {
          if (!closed) void loadOrders();
        });
        es.addEventListener('order_updated', () => {
          if (!closed) void loadOrders();
        });
        es.onerror = () => {
          if (closed) return;
          setLiveConnected(false);
          es?.close();
          es = null;
          retryTimer = window.setTimeout(() => void connect(), 5000);
        };
      } catch {
        if (!closed) {
          setLiveConnected(false);
          retryTimer = window.setTimeout(() => void connect(), 8000);
        }
      }
    };

    void connect();
    return () => {
      closed = true;
      setLiveConnected(false);
      if (retryTimer) window.clearTimeout(retryTimer);
      es?.close();
    };
  }, [restaurantId, loadOrders]);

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

  async function toggleOpenStatus() {
    if (!restaurantId || !storeInfo) return;
    setSettingsSaving(true);
    setNotice(null);
    try {
      const res = await api.updateRestaurantSettings(restaurantId, { is_open: !storeInfo.is_open });
      setStoreInfo(res.restaurant);
      setNotice({
        tone: 'ok',
        text: res.restaurant.is_open ? 'Store is now OPEN and accepting orders.' : 'Store is now CLOSED to new marketplace orders.',
      });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Failed to update store status.' });
    } finally {
      setSettingsSaving(false);
    }
  }

  async function saveStoreSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!restaurantId) return;
    setSettingsSaving(true);
    setNotice(null);
    try {
      const res = await api.updateRestaurantSettings(restaurantId, {
        description: storeDesc.trim() || null,
        service_radius_km: Number(storeRadius) || 8,
        delivery_fee: Number(storeFee) || 0,
        ...(storeLoc
          ? {
              address: storeLoc.formattedAddress,
              city: storeLoc.city ?? null,
              lat: storeLoc.lat,
              lng: storeLoc.lng,
            }
          : {}),
      });
      setStoreInfo(res.restaurant);
      setNotice({ tone: 'ok', text: 'Restaurant location and delivery settings saved.' });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Failed to save settings.' });
    } finally {
      setSettingsSaving(false);
    }
  }

  function openNewItemForm() {
    setEditingItem(null);
    setItemName('');
    setItemDesc('');
    setItemCategory('Mains');
    setItemPrice('249');
    setItemVeg(true);
    setItemPrep('15');
    setShowItemForm(true);
  }

  function openEditItemForm(item: MenuItemRecord) {
    setEditingItem(item);
    setItemName(item.name);
    setItemDesc(item.description);
    setItemCategory(item.category);
    setItemPrice(String(item.price));
    setItemVeg(item.is_veg);
    setItemPrep(String(item.prep_minutes));
    setShowItemForm(true);
  }

  async function handleSaveItem(e: React.FormEvent) {
    e.preventDefault();
    if (!restaurantId) return;
    setMenuLoading(true);
    setNotice(null);
    try {
      if (editingItem) {
        await api.updateMenuItem(restaurantId, editingItem.id, {
          name: itemName.trim(),
          description: itemDesc.trim(),
          category: itemCategory.trim(),
          price: Number(itemPrice),
          is_veg: itemVeg,
          prep_minutes: Number(itemPrep) || 15,
        });
        setNotice({ tone: 'ok', text: `Updated "${itemName.trim()}". Historical orders remain unchanged.` });
      } else {
        await api.createMenuItem(restaurantId, {
          name: itemName.trim(),
          description: itemDesc.trim(),
          category: itemCategory.trim(),
          price: Number(itemPrice),
          is_veg: itemVeg,
          prep_minutes: Number(itemPrep) || 15,
        });
        setNotice({ tone: 'ok', text: `Added "${itemName.trim()}" to your menu.` });
      }
      setShowItemForm(false);
      await loadMenuAndStore();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Failed to save menu item.' });
    } finally {
      setMenuLoading(false);
    }
  }

  async function toggleItemAvailability(item: MenuItemRecord) {
    if (!restaurantId) return;
    try {
      await api.updateMenuItem(restaurantId, item.id, { is_available: !item.is_available });
      await loadMenuAndStore();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Could not update availability.' });
    }
  }

  async function archiveItem(item: MenuItemRecord) {
    if (!restaurantId || !window.confirm(`Archive "${item.name}"? Past orders will keep their snapshot.`)) return;
    try {
      await api.archiveMenuItem(restaurantId, item.id);
      setNotice({ tone: 'ok', text: `Archived "${item.name}".` });
      await loadMenuAndStore();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Could not archive item.' });
    }
  }

  const newOrders = orders.filter((o) => o.status === 'PLACED');
  const preparing = orders.filter((o) => o.status === 'ACCEPTED');
  const ready = orders.filter((o) => o.status === 'READY' || o.status === 'PICKED_UP');
  const history = orders.filter((o) => o.status === 'DELIVERED' || o.status === 'CANCELLED');
  const activeMenuItems = menuItems.filter((m) => !m.is_archived);

  const navItems: NavItem[] = [
    { id: 'new', label: 'New Orders', Icon: Inbox, badge: newOrders.length },
    { id: 'preparing', label: 'Preparing', Icon: ChefHat, badge: preparing.length },
    { id: 'ready', label: 'Ready for Pickup', Icon: PackageCheck, badge: ready.length },
    { id: 'history', label: 'Order History', Icon: History },
    { id: 'menu', label: 'Menu', Icon: UtensilsCrossed, badge: activeMenuItems.length || undefined },
    { id: 'settings', label: 'Store Settings', Icon: Settings },
  ];

  const list = tab === 'new' ? newOrders : tab === 'preparing' ? preparing : tab === 'ready' ? ready : history;
  const pageTitle =
    tab === 'new'
      ? 'New Orders'
      : tab === 'preparing'
        ? 'Preparing'
        : tab === 'ready'
          ? 'Ready for Pickup'
          : tab === 'history'
            ? 'Order History'
            : tab === 'menu'
              ? 'Menu Management'
              : 'Store Settings';

  return (
    <AppShell
      user={user}
      roleTitle={storeInfo?.name ?? 'Restaurant'}
      pageTitle={pageTitle}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => setTab(id as RestTab)}
      liveState={liveConnected ? 'live' : 'reconnecting'}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={onSwitchEvalActor}
      onSignOut={onSignOut}
      headerRight={
        <div className="flex items-center gap-2">
          {storeInfo && (
            <Button
              size="xs"
              variant={storeInfo.is_open ? 'emerald' : 'danger'}
              disabled={settingsSaving}
              onClick={() => void toggleOpenStatus()}
            >
              <Power className="h-3.5 w-3.5" />
              {storeInfo.is_open ? 'Open' : 'Closed'}
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={() => void loadOrders()} aria-label="Refresh">
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
        </div>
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

        {/* MENU MANAGEMENT TAB */}
        {tab === 'menu' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">Your Menu</h2>
                <p className="text-xs text-gray-500">
                  Changes apply to new orders only. Past orders keep their original item and price snapshot.
                </p>
              </div>
              <Button size="sm" onClick={openNewItemForm}>
                <Plus className="h-4 w-4" /> Add Dish
              </Button>
            </div>

            {showItemForm && (
              <form onSubmit={(e) => void handleSaveItem(e)} className="surface-card p-5 space-y-3">
                <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                  {editingItem ? `Edit ${editingItem.name}` : 'Add New Menu Item'}
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="menu-item-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Dish name</label>
                    <input
                      id="menu-item-name"
                      required
                      value={itemName}
                      onChange={(e) => setItemName(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="menu-item-category" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Category</label>
                    <input
                      id="menu-item-category"
                      required
                      value={itemCategory}
                      onChange={(e) => setItemCategory(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="menu-item-price" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Price (₹)</label>
                    <input
                      id="menu-item-price"
                      type="number"
                      min="0"
                      step="1"
                      required
                      value={itemPrice}
                      onChange={(e) => setItemPrice(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="menu-item-prep" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Prep time (mins)</label>
                    <input
                      id="menu-item-prep"
                      type="number"
                      min="1"
                      max="180"
                      required
                      value={itemPrep}
                      onChange={(e) => setItemPrep(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="menu-item-desc" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Description</label>
                  <textarea
                    id="menu-item-desc"
                    rows={2}
                    value={itemDesc}
                    onChange={(e) => setItemDesc(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-2.5 text-sm"
                  />
                </div>
                <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                  <input type="checkbox" checked={itemVeg} onChange={(e) => setItemVeg(e.target.checked)} />
                  Vegetarian dish
                </label>
                <div className="flex items-center gap-2 pt-1">
                  <Button type="submit" size="sm" disabled={menuLoading}>
                    {menuLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                    {editingItem ? 'Save Changes' : 'Add to Menu'}
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => setShowItemForm(false)}>
                    Cancel
                  </Button>
                </div>
              </form>
            )}

            {menuLoading && activeMenuItems.length === 0 ? (
              <div className="surface-card p-8 text-center text-sm text-gray-500">Loading menu…</div>
            ) : activeMenuItems.length === 0 ? (
              <div className="surface-card p-10 text-center space-y-2">
                <UtensilsCrossed className="h-8 w-8 text-gray-300 mx-auto" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No dishes yet</p>
                <p className="text-xs text-gray-500">Add dishes so customers can order from your menu.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {activeMenuItems.map((item) => (
                  <div key={item.id} className="surface-card p-4 flex flex-col justify-between gap-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={cn(
                              'h-3.5 w-3.5 rounded-sm border flex items-center justify-center shrink-0',
                              item.is_veg ? 'border-emerald-700' : 'border-red-700',
                            )}
                          >
                            <span className={cn('h-1.5 w-1.5 rounded-full', item.is_veg ? 'bg-emerald-700' : 'bg-red-700')} />
                          </span>
                          <h4 className="text-sm font-semibold text-gray-900 dark:text-white truncate">{item.name}</h4>
                        </div>
                        <p className="text-[11px] text-gray-500">{item.category} · ~{item.prep_minutes} min</p>
                        {item.description && <p className="text-xs text-gray-600 dark:text-gray-300 line-clamp-2">{item.description}</p>}
                      </div>
                      <span className="text-sm font-bold text-gray-900 dark:text-white font-tabular shrink-0">
                        {friendlyCurrency(item.price)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-color)]">
                      <Button
                        size="xs"
                        variant={item.is_available ? 'emerald' : 'outline'}
                        onClick={() => void toggleItemAvailability(item)}
                      >
                        {item.is_available ? 'Available' : 'Sold Out'}
                      </Button>
                      <div className="flex items-center gap-1.5">
                        <Button size="xs" variant="outline" onClick={() => openEditItemForm(item)}>
                          <Edit3 className="h-3 w-3" /> Edit
                        </Button>
                        <Button
                          size="xs"
                          variant="danger"
                          onClick={() => void archiveItem(item)}
                          aria-label={`Archive ${item.name}`}
                          title={`Archive ${item.name}`}
                        >
                          <Archive className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* STORE SETTINGS TAB */}
        {tab === 'settings' && (
          <form onSubmit={(e) => void saveStoreSettings(e)} className="surface-card p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">{storeInfo?.name ?? 'Store Settings'}</h2>
                <p className="text-xs text-gray-500">Manage your pickup address, delivery radius, and availability.</p>
              </div>
              {storeInfo && (
                <Badge variant={storeInfo.is_open ? 'emerald' : 'red'}>
                  {storeInfo.is_open ? 'Accepting Orders' : 'Closed'}
                </Badge>
              )}
            </div>
            <div>
              <label htmlFor="store-description" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Description</label>
              <textarea
                id="store-description"
                rows={2}
                value={storeDesc}
                onChange={(e) => setStoreDesc(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-2.5 text-sm"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="store-service-radius" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Delivery service radius (km)</label>
                <input
                  id="store-service-radius"
                  type="number"
                  min="1"
                  max="25"
                  step="0.5"
                  value={storeRadius}
                  onChange={(e) => setStoreRadius(e.target.value)}
                  className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
                />
              </div>
              <div>
                <label htmlFor="store-delivery-fee" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Delivery fee (₹)</label>
                <input
                  id="store-delivery-fee"
                  type="number"
                  min="0"
                  max="500"
                  value={storeFee}
                  onChange={(e) => setStoreFee(e.target.value)}
                  className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1.5">Verified pickup location</label>
              <AddressPicker dark={dark} value={storeLoc} onChange={setStoreLoc} heightClass="h-52" />
            </div>
            <Button type="submit" size="sm" disabled={settingsSaving}>
              {settingsSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Save Store Settings
            </Button>
          </form>
        )}

        {/* ORDERS TABS */}
        {['new', 'preparing', 'ready', 'history'].includes(tab) && (
          loading ? (
            <div className="surface-card p-10 text-center text-sm text-gray-500">Loading kitchen queue…</div>
          ) : list.length === 0 ? (
            <div className="surface-card p-12 text-center space-y-2">
              <ChefHat className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
                No orders in {pageTitle.toLowerCase()}
              </p>
              <p className="text-xs text-gray-500">
                {tab === 'new'
                  ? 'Incoming customer orders for your store appear here live.'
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

                    {/* Ordered items & kitchen instructions */}
                    {order.items && order.items.length > 0 && (
                      <div className="rounded-lg bg-[var(--bg-muted)]/70 p-3 space-y-1.5 text-xs">
                        {order.items.map((item, idx) => (
                          <div key={`${item.name}-${idx}`} className="flex items-start justify-between gap-2">
                            <div>
                              <span className="font-semibold text-gray-900 dark:text-white">{item.qty}× </span>
                              <span className="text-gray-800 dark:text-gray-200">{item.name}</span>
                              {item.addons && item.addons.length > 0 && (
                                <p className="text-[11px] text-gray-500 pl-4">
                                  + {item.addons.map((a) => a.name).join(', ')}
                                </p>
                              )}
                              {item.cooking_instructions && (
                                <p className="text-[11px] italic text-amber-700 dark:text-amber-300 pl-4">
                                  Note: {item.cooking_instructions}
                                </p>
                              )}
                            </div>
                            <span className="font-tabular text-gray-600 dark:text-gray-300 shrink-0">
                              {friendlyCurrency(item.price * item.qty, order.currency)}
                            </span>
                          </div>
                        ))}
                        {order.cooking_instructions && (
                          <p className="pt-1.5 border-t border-[var(--border-color)] text-[11px] text-amber-800 dark:text-amber-200">
                            <strong>Kitchen note:</strong> {order.cooking_instructions}
                          </p>
                        )}
                      </div>
                    )}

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
          )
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
