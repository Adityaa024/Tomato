import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bookmark,
  CheckCircle2,
  Clock,
  CreditCard,
  Heart,
  HelpCircle,
  Loader2,
  MapPin,
  Minus,
  Package,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  ShoppingBag,
  ShoppingCart,
  Star,
  Store,
  Trash2,
  UserCircle2,
  X,
} from 'lucide-react';
import { AddressPicker, type SelectedLocation } from '@/components/shared/AddressPicker';
import { AppShell, type NavItem } from '@/components/shared/AppShell';
import { DeliveryMap } from '@/components/shared/DeliveryMap';
import { DemoGuideBar } from '@/components/shared/DemoGuideBar';
import { IncidentReportModal } from '@/components/shared/IncidentPanel';
import { OrderAssistantPanel } from '@/components/shared/OrderAssistantPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useOrderTracking } from '@/hooks/useOrderTracking';
import { api, ApiError } from '@/lib/api';
import {
  friendlyCurrency,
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
import { cn, haversineKm, ORDER_LIFECYCLE_STEPS } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type {
  ActorOrder,
  AuthUser,
  CartEntry,
  CustomerAddress,
  MarketplaceRestaurant,
  MenuItemRecord,
  OrderReceipt,
} from '@/types/api';
import { ReceiptModal, ReviewModal } from './CustomerOrderModals';

type CustomerTab = 'explore' | 'cart' | 'orders' | 'track' | 'addresses' | 'help' | 'profile';

const CUISINE_FILTERS = [
  'All',
  'North Indian',
  'South Indian',
  'Chinese',
  'Biryani',
  'Pizza',
  'Burgers',
  'Desserts',
  'Healthy Meals',
];

const DEFAULT_DELIVERY_LOC: SelectedLocation = {
  lat: 28.6289,
  lng: 77.2191,
  formattedAddress: 'Connaught Place, New Delhi',
  city: 'New Delhi',
};

interface PersistedCart {
  restaurant: MarketplaceRestaurant;
  items: CartEntry[];
}

function formatSavedAddress(a: Pick<CustomerAddress, 'house_flat' | 'formatted_address'>): string {
  const house = a.house_flat?.trim();
  const formatted = a.formatted_address?.trim() ?? '';
  if (!house) return formatted;
  if (!formatted) return house;
  return formatted.toLowerCase().includes(house.toLowerCase()) ? formatted : `${house}, ${formatted}`;
}

interface CustomerAppProps {
  user: AuthUser;
  dark: boolean;
  onToggleTheme: () => void;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onAuthExpired: () => void;
  onSignOut: () => void;
}

export function CustomerApp({
  user,
  dark,
  onToggleTheme,
  evalSandbox,
  onSwitchEvalActor,
  onAuthExpired,
  onSignOut,
}: CustomerAppProps) {
  const cartKey = `tomato_cart_${user.id}`;
  const [tab, setTab] = useState<CustomerTab>('explore');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Delivery location & saved addresses
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
  const [deliveryLoc, setDeliveryLoc] = useState<SelectedLocation>(
    evalSandbox?.near
      ? {
          lat: evalSandbox.near.lat,
          lng: evalSandbox.near.lng,
          formattedAddress: 'Demo Sandbox Zone (Isolated)',
        }
      : DEFAULT_DELIVERY_LOC,
  );
  const [showLocationPicker, setShowLocationPicker] = useState(false);

  // Add new address form state
  const [addrLabel, setAddrLabel] = useState<'HOME' | 'WORK' | 'OTHER'>('HOME');
  const [addrHouse, setAddrHouse] = useState('');
  const [addrLandmark, setAddrLandmark] = useState('');
  const [addrPin, setAddrPin] = useState<SelectedLocation | null>(null);

  // Marketplace discovery state
  const [restaurants, setRestaurants] = useState<MarketplaceRestaurant[]>([]);
  const [restLoading, setRestLoading] = useState(true);
  const [searchQ, setSearchQ] = useState('');
  const [cuisineFilter, setCuisineFilter] = useState('All');
  const [vegOnly, setVegOnly] = useState(false);
  const [openOnly, setOpenOnly] = useState(false);
  const [favOnly, setFavOnly] = useState(false);
  const [maxPrice, setMaxPrice] = useState<number | undefined>(undefined);
  const [showOutOfRange, setShowOutOfRange] = useState(false);

  // Active restaurant menu view
  const [activeRest, setActiveRest] = useState<MarketplaceRestaurant | null>(null);
  const [activeMenu, setActiveMenu] = useState<MenuItemRecord[]>([]);
  const [menuLoading, setMenuLoading] = useState(false);
  const [addonModalItem, setAddonModalItem] = useState<MenuItemRecord | null>(null);
  const [modalAddons, setModalAddons] = useState<string[]>([]);
  const [modalNote, setModalNote] = useState('');

  // Persistent cart scoped strictly to user.id
  const [cart, setCart] = useState<PersistedCart | null>(() => {
    try {
      const raw = sessionStorage.getItem(cartKey);
      return raw ? (JSON.parse(raw) as PersistedCart) : null;
    } catch {
      return null;
    }
  });
  const [deliveryInstructions, setDeliveryInstructions] = useState('');
  const [orderCookingNote, setOrderCookingNote] = useState('');
  const draftKeyRef = useRef<string>(`mkt-${crypto.randomUUID()}`);
  const submittingRef = useRef(false);

  // Orders & modals
  const [orders, setOrders] = useState<ActorOrder[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [reportOrderId, setReportOrderId] = useState<string | null>(null);
  const [receiptModal, setReceiptModal] = useState<OrderReceipt | null>(null);
  const [reviewTarget, setReviewTarget] = useState<ActorOrder | null>(null);

  useEffect(() => {
    try {
      if (cart && cart.items.length > 0) {
        sessionStorage.setItem(cartKey, JSON.stringify(cart));
      } else {
        sessionStorage.removeItem(cartKey);
      }
    } catch {
      // ignore storage quota errors
    }
    draftKeyRef.current = `mkt-${crypto.randomUUID()}`;
  }, [cart, cartKey]);

  useEffect(() => {
    draftKeyRef.current = `mkt-${crypto.randomUUID()}`;
  }, [deliveryLoc.lat, deliveryLoc.lng, selectedAddressId, deliveryInstructions, orderCookingNote]);

  const loadAddresses = useCallback(async () => {
    try {
      const res = await api.listAddresses();
      setAddresses(res.addresses);
      const def = res.addresses.find((a) => a.is_default) ?? res.addresses[0];
      if (def && !evalSandbox) {
        setSelectedAddressId(def.id);
        setDeliveryLoc({
          lat: def.lat,
          lng: def.lng,
          formattedAddress: formatSavedAddress(def),
        });
      }
    } catch {
      // Non-fatal
    }
  }, [evalSandbox]);

  const loadRestaurants = useCallback(
    async (signal?: AbortSignal) => {
      setRestLoading(true);
      try {
        const res = await api.discoverRestaurants(
          {
            nearLat: deliveryLoc.lat,
            nearLng: deliveryLoc.lng,
            q: searchQ || undefined,
            cuisine: cuisineFilter !== 'All' ? cuisineFilter : undefined,
            vegOnly,
            openOnly,
            favouritesOnly: favOnly,
            maxPrice,
            serviceableOnly: !showOutOfRange,
            limit: 60,
          },
          signal,
        );
        if (!signal?.aborted) {
          const ownSandboxRestId = evalSandbox?.actors.find((a) => a.role === 'restaurant')?.id;
          const isAtSandbox =
            evalSandbox?.near &&
            Math.abs(deliveryLoc.lat - evalSandbox.near.lat) < 0.05 &&
            Math.abs(deliveryLoc.lng - evalSandbox.near.lng) < 0.05;
          if (ownSandboxRestId && isAtSandbox) {
            setRestaurants(res.restaurants.filter((r) => r.id === ownSandboxRestId));
          } else {
            setRestaurants(res.restaurants);
          }
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) onAuthExpired();
      } finally {
        if (!signal?.aborted) setRestLoading(false);
      }
    },
    [deliveryLoc.lat, deliveryLoc.lng, searchQ, cuisineFilter, vegOnly, openOnly, favOnly, maxPrice, showOutOfRange, evalSandbox, onAuthExpired],
  );

  const loadOrders = useCallback(async () => {
    try {
      const ordRes = await api.listMyOrders(50);
      setOrders(ordRes.orders);
      if (ordRes.orders.length > 0 && !selectedOrderId) {
        setSelectedOrderId(ordRes.orders[0]!.id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthExpired();
    } finally {
      setOrdersLoading(false);
    }
  }, [selectedOrderId, onAuthExpired]);

  useEffect(() => {
    void loadAddresses();
    void loadOrders();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadOrders();
    }, 9000);
    return () => window.clearInterval(timer);
  }, [loadAddresses, loadOrders]);

  useEffect(() => {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => void loadRestaurants(ctrl.signal), searchQ ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [loadRestaurants, searchQ]);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) ?? orders[0] ?? null;
  const tracking = useOrderTracking(selectedOrder?.id ?? null, tab === 'track', onAuthExpired);

  useEffect(() => {
    const snap = tracking.snapshot;
    if (!snap) return;
    setOrders((prev) =>
      prev.map((o) =>
        o.id === snap.order_id
          ? {
              ...o,
              status: snap.status,
              payment_status: snap.payment_status,
              dispatch_status: snap.dispatch_status,
              assigned_rider_id: snap.assigned_rider_id,
            }
          : o,
      ),
    );
  }, [tracking.snapshot?.status, tracking.snapshot?.payment_status, tracking.snapshot?.dispatch_status, tracking.snapshot?.assigned_rider_id]);

  async function openRestaurant(restId: string) {
    setMenuLoading(true);
    setTab('explore');
    try {
      const res = await api.getMarketplaceRestaurant(restId, { lat: deliveryLoc.lat, lng: deliveryLoc.lng });
      setActiveRest(res.restaurant);
      setActiveMenu(res.menu_items);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Failed to load restaurant menu.' });
    } finally {
      setMenuLoading(false);
    }
  }

  async function toggleFavourite(rest: MarketplaceRestaurant, e: React.MouseEvent) {
    e.stopPropagation();
    try {
      if (rest.is_favourite) {
        await api.removeFavourite(rest.id);
      } else {
        await api.addFavourite(rest.id);
      }
      setRestaurants((prev) =>
        prev.map((r) => (r.id === rest.id ? { ...r, is_favourite: !rest.is_favourite } : r)),
      );
      if (activeRest?.id === rest.id) {
        setActiveRest({ ...activeRest, is_favourite: !rest.is_favourite });
      }
    } catch {
      setNotice({ tone: 'err', text: 'Could not update favourites.' });
    }
  }

  function addItemToCart(rest: MarketplaceRestaurant, item: MenuItemRecord, addonIds: string[], note: string) {
    if (!rest.is_open) {
      setNotice({ tone: 'err', text: `${rest.name} is currently closed.` });
      return;
    }
    if (!rest.is_serviceable) {
      setNotice({
        tone: 'err',
        text: `${rest.name} delivers within ${rest.service_radius_km} km. Change your delivery address to order here.`,
      });
      return;
    }
    if (cart && cart.items.length > 0 && cart.restaurant.id !== rest.id) {
      const ok = window.confirm(
        `Your cart has items from ${cart.restaurant.name}. Clear cart and start a new order from ${rest.name}?`,
      );
      if (!ok) return;
    }
    const sortedAddons = [...addonIds].sort();
    const key = `${item.id}|${sortedAddons.join(',')}|${note.trim()}`;
    setCart((prev) => {
      const baseItems = prev && prev.restaurant.id === rest.id ? [...prev.items] : [];
      const existing = baseItems.find((e) => e.key === key);
      if (existing) {
        existing.qty = Math.min(20, existing.qty + 1);
      } else {
        baseItems.push({ key, menuItem: item, qty: 1, selectedAddonIds: sortedAddons, cookingInstructions: note.trim() });
      }
      return { restaurant: rest, items: baseItems };
    });
    setNotice({ tone: 'ok', text: `Added ${item.name} to your cart.` });
  }

  function updateCartQty(entryKey: string, delta: number) {
    setCart((prev) => {
      if (!prev) return null;
      const updated = prev.items
        .map((e) => (e.key === entryKey ? { ...e, qty: e.qty + delta } : e))
        .filter((e) => e.qty > 0);
      return updated.length > 0 ? { ...prev, items: updated } : null;
    });
  }

  const cartStats = useMemo(() => {
    if (!cart || cart.items.length === 0) return { count: 0, subtotal: 0, deliveryFee: 0, total: 0, distanceKm: null, serviceable: true };
    let count = 0;
    let subtotal = 0;
    for (const entry of cart.items) {
      count += entry.qty;
      const addonSum = entry.selectedAddonIds.reduce((s, id) => {
        const a = entry.menuItem.addons.find((x) => x.id === id);
        return s + (a ? a.price : 0);
      }, 0);
      subtotal += (entry.menuItem.price + addonSum) * entry.qty;
    }
    const distanceKm = haversineKm(cart.restaurant.lat, cart.restaurant.lng, deliveryLoc.lat, deliveryLoc.lng);
    const serviceable = distanceKm <= cart.restaurant.service_radius_km;
    return {
      count,
      subtotal,
      deliveryFee: cart.restaurant.delivery_fee,
      total: subtotal + cart.restaurant.delivery_fee,
      distanceKm: Number(distanceKm.toFixed(2)),
      serviceable,
    };
  }, [cart, deliveryLoc.lat, deliveryLoc.lng]);

  async function handleCheckout() {
    if (!cart || cart.items.length === 0 || submittingRef.current) return;
    if (!cartStats.serviceable) {
      setNotice({
        tone: 'err',
        text: `Your selected delivery address is ${cartStats.distanceKm} km away. ${cart.restaurant.name} only delivers within ${cart.restaurant.service_radius_km} km.`,
      });
      return;
    }
    submittingRef.current = true;
    setBusy('checkout');
    setNotice(null);
    try {
      const created = await api.createMarketplaceOrder(draftKeyRef.current, {
        restaurant_id: cart.restaurant.id,
        menu_items: cart.items.map((e) => ({
          menu_item_id: e.menuItem.id,
          qty: e.qty,
          addon_ids: e.selectedAddonIds.length > 0 ? e.selectedAddonIds : undefined,
          cooking_instructions: e.cookingInstructions || undefined,
        })),
        ...(selectedAddressId
          ? { address_id: selectedAddressId }
          : { delivery: { lat: deliveryLoc.lat, lng: deliveryLoc.lng, address: deliveryLoc.formattedAddress } }),
        delivery_instructions: deliveryInstructions.trim() || undefined,
        cooking_instructions: orderCookingNote.trim() || undefined,
      });
      draftKeyRef.current = `mkt-${crypto.randomUUID()}`;
      setCart(null);
      setDeliveryInstructions('');
      setOrderCookingNote('');
      setSelectedOrderId(created.id);
      setNotice({
        tone: 'ok',
        text: `${friendlyOrderRef(created.id)} placed! Tap Confirm Payment below to send it to the kitchen.`,
      });
      await loadOrders();
      setTab('track');
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message, err.details) : 'Checkout failed.',
      });
    } finally {
      submittingRef.current = false;
      setBusy(null);
    }
  }

  async function handleConfirmPayment(orderId: string) {
    setBusy(`pay-${orderId}`);
    setNotice(null);
    try {
      await api.evalPayOrder(orderId);
      setNotice({ tone: 'ok', text: 'Simulated payment confirmed! Kitchen can now accept your order.' });
      await loadOrders();
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not confirm payment.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleCancel(orderId: string) {
    if (!window.confirm(`Cancel ${friendlyOrderRef(orderId)}?`)) return;
    setBusy(`cancel-${orderId}`);
    try {
      await api.updateOrderStatus(orderId, 'CANCELLED', 'Cancelled by customer');
      setNotice({ tone: 'ok', text: `${friendlyOrderRef(orderId)} cancelled.` });
      await loadOrders();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Could not cancel order.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleReorder(orderId: string) {
    setBusy(`reorder-${orderId}`);
    try {
      const res = await api.reorderFromOrder(orderId);
      const restInfo = await api.getMarketplaceRestaurant(res.restaurant.id, { lat: deliveryLoc.lat, lng: deliveryLoc.lng });
      const entries: CartEntry[] = [];
      for (const av of res.available_items) {
        const mi = restInfo.menu_items.find((m) => m.id === av.menu_item_id);
        if (!mi) continue;
        entries.push({
          key: `${mi.id}||${av.cooking_instructions ?? ''}`,
          menuItem: mi,
          qty: av.qty,
          selectedAddonIds: [],
          cookingInstructions: av.cooking_instructions ?? '',
        });
      }
      if (entries.length === 0) {
        setNotice({ tone: 'err', text: 'None of the items from that order are currently available.' });
        return;
      }
      setCart({ restaurant: restInfo.restaurant, items: entries });
      const notes: string[] = [];
      if (res.unavailable_items.length > 0) notes.push(`${res.unavailable_items.length} unavailable item(s) skipped`);
      if (res.available_items.some((i) => i.price_changed)) notes.push('current prices applied');
      setNotice({
        tone: 'ok',
        text: `Loaded ${entries.length} item(s) into your cart${notes.length ? ` (${notes.join('; ')})` : ''}.`,
      });
      setTab('cart');
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Could not reorder this order.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleQuickSandboxOrder() {
    const restActor = evalSandbox?.actors.find((a) => a.role === 'restaurant');
    if (!restActor || !evalSandbox?.near) return;
    setBusy('quick-demo');
    try {
      const created = await api.createOrder(`demo-${crypto.randomUUID()}`, {
        restaurant_id: restActor.id,
        total: 499,
        items: [{ name: 'Demo Combo Meal (Butter Chicken + Naan + Lassi)', qty: 1, price: 499 }],
        delivery: {
          lat: evalSandbox.near.lat + 0.008,
          lng: evalSandbox.near.lng + 0.006,
          address: `Demo Delivery Pin (${deliveryLoc.city || 'Sandbox Area'})`,
        },
        note: 'Guided Demo Order',
      });
      await loadOrders();
      setSelectedOrderId(created.id);
      setNotice({
        tone: 'ok',
        text: `Demo ${friendlyOrderRef(created.id)} placed! Click Confirm Payment next.`,
      });
      setTab('orders');
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof ApiError ? friendlyErrorMessage(err.code, err.message) : 'Could not place demo order.',
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleOpenReceipt(orderId: string) {
    try {
      const res = await api.getOrderReceipt(orderId);
      setReceiptModal(res.receipt);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Could not load receipt.' });
    }
  }

  async function handleSaveAddress(e: React.FormEvent) {
    e.preventDefault();
    const pin = addrPin ?? deliveryLoc;
    setBusy('save-addr');
    try {
      const res = await api.createAddress({
        label: addrLabel,
        house_flat: addrHouse.trim() || undefined,
        landmark: addrLandmark.trim() || undefined,
        formatted_address: pin.formattedAddress,
        lat: pin.lat,
        lng: pin.lng,
        is_default: addresses.length === 0,
      });
      setAddrHouse('');
      setAddrLandmark('');
      setAddrPin(null);
      await loadAddresses();
      setSelectedAddressId(res.address.id);
      setDeliveryLoc({
        lat: res.address.lat,
        lng: res.address.lng,
        formattedAddress: [res.address.house_flat, res.address.formatted_address].filter(Boolean).join(', '),
      });
      setNotice({ tone: 'ok', text: `Saved ${res.address.label} address.` });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof ApiError ? err.message : 'Could not save address.' });
    } finally {
      setBusy(null);
    }
  }

  const activeCount = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length;
  const navItems: NavItem[] = [
    { id: 'explore', label: 'Explore', Icon: Store },
    { id: 'cart', label: 'Cart', Icon: ShoppingCart, badge: cartStats.count || undefined },
    { id: 'orders', label: 'My Orders', Icon: ShoppingBag, badge: activeCount || undefined },
    { id: 'track', label: 'Track Order', Icon: MapPin },
    { id: 'addresses', label: 'Addresses', Icon: Bookmark },
    { id: 'help', label: 'Help', Icon: HelpCircle },
    { id: 'profile', label: 'Profile', Icon: UserCircle2 },
  ];

  const pageTitle =
    tab === 'explore'
      ? activeRest ? friendlyDisplayName(activeRest.name) : 'Order Food'
      : tab === 'cart'
        ? 'Cart & Checkout'
        : tab === 'orders'
          ? 'My Orders'
          : tab === 'track'
            ? 'Track Order'
            : tab === 'addresses'
              ? 'Saved Addresses'
              : tab === 'help'
                ? 'Help & Support'
                : 'Profile';

  const snap = tracking.snapshot;
  const currentSnap = snap && selectedOrder?.id === snap.order_id ? snap : null;
  const activeOrder = currentSnap
    ? {
        ...selectedOrder!,
        status: currentSnap.status,
        payment_status: currentSnap.payment_status,
        dispatch_status: currentSnap.dispatch_status,
        assigned_rider_id: currentSnap.assigned_rider_id,
      }
    : selectedOrder;
  const stepIndex = activeOrder ? ORDER_LIFECYCLE_STEPS.indexOf(activeOrder.status) : -1;
  const isTerminalOrder = activeOrder !== null && (activeOrder.status === 'DELIVERED' || activeOrder.status === 'CANCELLED');

  // Group active menu by category
  const groupedMenu = useMemo(() => {
    const map = new Map<string, MenuItemRecord[]>();
    for (const item of activeMenu) {
      if (vegOnly && !item.is_veg) continue;
      const arr = map.get(item.category) ?? [];
      arr.push(item);
      map.set(item.category, arr);
    }
    return Array.from(map.entries());
  }, [activeMenu, vegOnly]);

  return (
    <AppShell
      user={user}
      roleTitle="Customer"
      pageTitle={pageTitle}
      navItems={navItems}
      activeTab={tab}
      onSelectTab={(id) => {
        if (id === 'explore') setActiveRest(null);
        setTab(id as CustomerTab);
      }}
      liveState={tab === 'track' && activeOrder && !isTerminalOrder ? tracking.connectionState : undefined}
      dark={dark}
      onToggleTheme={onToggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={onSwitchEvalActor}
      onSignOut={onSignOut}
      headerRight={
        <div className="flex items-center gap-2">
          {cartStats.count > 0 && tab !== 'cart' && (
            <Button size="xs" onClick={() => setTab('cart')}>
              <ShoppingCart className="h-3.5 w-3.5" />
              {cartStats.count} · {friendlyCurrency(cartStats.total)}
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={() => { void loadRestaurants(); void loadOrders(); }} aria-label="Refresh">
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      }
      subHeader={
        evalSandbox ? (
          <DemoGuideBar currentRole="customer" sandbox={evalSandbox} onSwitch={onSwitchEvalActor} />
        ) : undefined
      }
    >
      {notice && (
        <div
          className={cn(
            'mb-4 rounded-xl border px-4 py-3 text-sm flex items-center justify-between gap-2',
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

      {/* TAB 1: EXPLORE / MARKETPLACE */}
      {tab === 'explore' && !activeRest && (
        <div className="max-w-6xl mx-auto space-y-5">
          {evalSandbox && (
            <div className="surface-card border-amber-300/80 dark:border-amber-500/30 bg-amber-50/60 dark:bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5 min-w-0">
                <p className="text-sm font-semibold text-amber-950 dark:text-amber-200">
                  Interactive Demo Sandbox — All 4 Tabs Connected
                </p>
                <p className="text-xs text-amber-900/80 dark:text-amber-200/80 max-w-2xl">
                  Order from your <strong>Demo Kitchen</strong> below (or tap Quick Order), then switch to <strong>Restaurant</strong> to accept &amp; mark Ready and <strong>Rider 1 / Rider 2</strong> → <strong>Go Online</strong> to receive the offer.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={busy === 'quick-demo'}
                  onClick={() => void handleQuickSandboxOrder()}
                >
                  {busy === 'quick-demo' ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Creating order…
                    </>
                  ) : (
                    'Place Quick Order (₹499)'
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const isDelhi = Math.abs(deliveryLoc.lat - DEFAULT_DELIVERY_LOC.lat) < 0.05;
                    setSelectedAddressId(null);
                    setDeliveryLoc(
                      isDelhi && evalSandbox.near
                        ? {
                            lat: evalSandbox.near.lat,
                            lng: evalSandbox.near.lng,
                            formattedAddress: 'Demo Sandbox Zone (Isolated)',
                          }
                        : DEFAULT_DELIVERY_LOC,
                    );
                  }}
                >
                  {Math.abs(deliveryLoc.lat - DEFAULT_DELIVERY_LOC.lat) < 0.05
                    ? 'Back to My Demo Kitchen'
                    : 'View 8 Catalog Kitchens'}
                </Button>
              </div>
            </div>
          )}

          {evalSandbox &&
            Math.abs(deliveryLoc.lat - DEFAULT_DELIVERY_LOC.lat) < 0.05 && (
              <div className="rounded-xl border border-red-200 dark:border-red-500/30 bg-red-50/70 dark:bg-red-500/10 px-4 py-2.5 text-xs text-red-800 dark:text-red-200">
                <strong>Note:</strong> The 8 Connaught Place catalog kitchens belong to separate owner accounts (not connected to your top <strong>Restaurant / Rider 1 / Rider 2</strong> tabs). Switch <strong>Back to My Demo Kitchen</strong> to run the full 4-role delivery flow.
              </div>
            )}

          {/* Delivery location selector bar */}
          <div className="surface-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setShowLocationPicker((v) => !v)}
                className="flex items-center gap-2 text-left cursor-pointer min-w-0"
              >
                <div className="h-9 w-9 rounded-full bg-[#FEF2F2] dark:bg-red-500/15 text-[#E23744] flex items-center justify-center shrink-0">
                  <MapPin className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-[#E23744]">Delivering to</p>
                  <p className="text-sm font-semibold text-gray-900 dark:text-white truncate max-w-md">
                    {deliveryLoc.formattedAddress}
                  </p>
                </div>
              </button>
              <Button size="xs" variant="outline" onClick={() => setShowLocationPicker((v) => !v)}>
                {showLocationPicker ? 'Done' : 'Change Location'}
              </Button>
            </div>

            {showLocationPicker && (
              <div className="pt-3 border-t border-[var(--border-color)] space-y-3">
                {addresses.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {addresses.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => {
                          setSelectedAddressId(a.id);
                          setDeliveryLoc({
                            lat: a.lat,
                            lng: a.lng,
                            formattedAddress: formatSavedAddress(a),
                          });
                          setShowLocationPicker(false);
                        }}
                        className={cn(
                          'rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer',
                          selectedAddressId === a.id
                            ? 'bg-[#FEF2F2] border-[#E23744] text-[#E23744]'
                            : 'bg-[var(--bg-muted)] border-[var(--border-color)] text-gray-700 dark:text-gray-200',
                        )}
                      >
                        {a.label}: {formatSavedAddress(a).slice(0, 36)}
                      </button>
                    ))}
                  </div>
                )}
                <AddressPicker
                  dark={dark}
                  value={deliveryLoc}
                  onChange={(loc) => {
                    setSelectedAddressId(null);
                    setDeliveryLoc(loc);
                  }}
                />
              </div>
            )}

            {/* Search & Filters */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  aria-label="Search restaurants or dishes"
                  placeholder="Search restaurants or dishes (e.g. biryani, dosa, burger)…"
                  className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-9 pr-3 text-sm"
                />
              </div>
              <Button size="sm" variant={vegOnly ? 'emerald' : 'outline'} onClick={() => setVegOnly((v) => !v)}>
                Veg Only
              </Button>
              <Button size="sm" variant={openOnly ? 'default' : 'outline'} onClick={() => setOpenOnly((v) => !v)}>
                Open Now
              </Button>
              <Button size="sm" variant={favOnly ? 'default' : 'outline'} onClick={() => setFavOnly((v) => !v)}>
                <Heart className={cn('h-3.5 w-3.5', favOnly && 'fill-current')} /> Favourites
              </Button>
              <Button
                size="sm"
                variant={maxPrice === 250 ? 'default' : 'outline'}
                onClick={() => setMaxPrice((p) => (p === 250 ? undefined : 250))}
              >
                Under ₹250
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {CUISINE_FILTERS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCuisineFilter(c)}
                  className={cn(
                    'rounded-full px-3 py-1 text-xs font-medium border cursor-pointer transition-colors',
                    cuisineFilter === c
                      ? 'bg-[#E23744] text-white border-[#E23744]'
                      : 'bg-[var(--bg-muted)] text-gray-700 dark:text-gray-200 border-[var(--border-color)] hover:border-[#E23744]',
                  )}
                >
                  {c}
                </button>
              ))}
              <label className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-gray-500 cursor-pointer">
                <input type="checkbox" checked={showOutOfRange} onChange={(e) => setShowOutOfRange(e.target.checked)} />
                Show out-of-range
              </label>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">
              Nearby Restaurants ({restaurants.length})
            </h2>
            <span className="text-[11px] text-gray-500">Demo catalog clearly labeled · No synthetic ratings</span>
          </div>

          {restLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {[1, 2, 3].map((n) => (
                <div key={n} className="surface-card h-64 animate-pulse" />
              ))}
            </div>
          ) : restaurants.length === 0 ? (
            <div className="surface-card p-12 text-center space-y-3">
              <Store className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                No serviceable restaurants found near {deliveryLoc.formattedAddress}
              </p>
              <p className="text-xs text-gray-500 max-w-md mx-auto">
                Our 8 stocked demonstration kitchens are seeded around Connaught Place, New Delhi (8 km delivery radius). Clear your filters or switch your pin there to browse full menus.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  size="sm"
                  onClick={() => {
                    setSearchQ('');
                    setCuisineFilter('All');
                    setVegOnly(false);
                    setOpenOnly(false);
                    setFavOnly(false);
                    setMaxPrice(undefined);
                    setSelectedAddressId(null);
                    setDeliveryLoc(DEFAULT_DELIVERY_LOC);
                  }}
                >
                  Browse 8 Demo Kitchens (Connaught Place)
                </Button>
                {!showOutOfRange && (
                  <Button size="sm" variant="outline" onClick={() => setShowOutOfRange(true)}>
                    Show out-of-range
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {restaurants.map((r) => (
                <article
                  key={r.id}
                  onClick={() => void openRestaurant(r.id)}
                  className={cn(
                    'surface-card overflow-hidden cursor-pointer transition-all hover:shadow-md flex flex-col',
                    !r.is_serviceable && 'opacity-70',
                  )}
                >
                  <div className="relative h-36 bg-[var(--bg-muted)] overflow-hidden">
                    {r.image_url ? (
                      <img src={r.image_url} alt={r.name} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-gray-400">
                        <Store className="h-10 w-10" />
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={(e) => void toggleFavourite(r, e)}
                      aria-label={r.is_favourite ? 'Remove from favourites' : 'Add to favourites'}
                      className="absolute top-2.5 right-2.5 h-8 w-8 rounded-full bg-white/90 dark:bg-[#171A21]/90 flex items-center justify-center shadow-xs cursor-pointer"
                    >
                      <Heart className={cn('h-4 w-4', r.is_favourite ? 'fill-[#E23744] text-[#E23744]' : 'text-gray-600')} />
                    </button>
                    <div className="absolute bottom-2 left-2 flex gap-1.5">
                      {r.is_demo && <Badge variant="neutral">Demo Catalog</Badge>}
                      {!r.is_open && <Badge variant="red">Closed</Badge>}
                      {!r.is_serviceable && <Badge variant="amber">Out of Range</Badge>}
                      {r.menu_item_count === 0 && <Badge variant="neutral">No menu yet</Badge>}
                    </div>
                  </div>
                  <div className="p-4 flex-1 flex flex-col justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-sm font-bold text-gray-900 dark:text-white leading-snug">{friendlyDisplayName(r.name)}</h3>
                        {r.review_count > 0 && r.avg_rating !== null && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-emerald-600 text-white px-1.5 py-0.5 text-[10px] font-bold shrink-0">
                            {r.avg_rating} <Star className="h-2.5 w-2.5 fill-current" /> ({r.review_count})
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-gray-500 truncate">{r.cuisines.length > 0 ? r.cuisines.join(' · ') : 'Kitchen'}</p>
                      {r.matching_dishes && r.matching_dishes.length > 0 && (
                        <p className="text-[11px] text-[#E23744] truncate">
                          Matches: {r.matching_dishes.map((d) => d.name).join(', ')}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-gray-600 dark:text-gray-300 pt-2 border-t border-[var(--border-color)]">
                      <span>{r.distance_km !== null ? `${r.distance_km} km` : 'Nearby'} · ~{r.avg_prep_minutes}m prep</span>
                      <span className="font-medium">{friendlyCurrency(r.delivery_fee)} delivery</span>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}

      {/* RESTAURANT MENU VIEW */}
      {tab === 'explore' && activeRest && (
        <div className="max-w-4xl mx-auto space-y-4">
          <Button size="xs" variant="outline" onClick={() => setActiveRest(null)}>
            <ArrowLeft className="h-3.5 w-3.5" /> Back to restaurants
          </Button>

          <div className="surface-card overflow-hidden">
            {activeRest.image_url && (
              <img src={activeRest.image_url} alt={activeRest.name} className="w-full h-44 object-cover" />
            )}
            <div className="p-5 space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-xl font-bold text-gray-900 dark:text-white">{friendlyDisplayName(activeRest.name)}</h2>
                  <p className="text-xs text-gray-500">{activeRest.cuisines.join(' · ')} {activeRest.address ? `· ${activeRest.address}` : ''}</p>
                </div>
                <div className="flex gap-1.5">
                  {activeRest.is_demo && <Badge variant="neutral">Demo</Badge>}
                  <Badge variant={activeRest.is_open ? 'emerald' : 'red'}>{activeRest.is_open ? 'Open' : 'Closed'}</Badge>
                  {!activeRest.is_serviceable && <Badge variant="amber">Out of Delivery Range</Badge>}
                </div>
              </div>
              {activeRest.description && <p className="text-xs text-gray-600 dark:text-gray-300">{activeRest.description}</p>}
              <p className="text-xs text-gray-500">
                Delivers within {activeRest.service_radius_km} km · Fee {friendlyCurrency(activeRest.delivery_fee)} · Est. prep ~{activeRest.avg_prep_minutes} mins
                {activeRest.distance_km !== null ? ` · ${activeRest.distance_km} km from your pin` : ''}
              </p>
            </div>
          </div>

          {menuLoading ? (
            <div className="surface-card p-8 text-center text-sm text-gray-500">Loading menu…</div>
          ) : groupedMenu.length === 0 ? (
            <div className="surface-card p-8 text-center space-y-2">
              <p className="text-sm font-medium text-gray-800 dark:text-gray-200">
                {activeMenu.length === 0
                  ? 'This restaurant hasn’t added any dishes yet.'
                  : vegOnly
                    ? 'No vegetarian dishes match the current filter.'
                    : 'No dishes match the current filter.'}
              </p>
              {activeMenu.length === 0 ? (
                <p className="text-xs text-gray-500">
                  Add dishes from the Restaurant Dashboard → Menu, or go back to browse our 8 stocked demo restaurants.
                </p>
              ) : vegOnly ? (
                <Button size="xs" variant="outline" onClick={() => setVegOnly(false)}>
                  Clear Veg Filter
                </Button>
              ) : null}
            </div>
          ) : (
            groupedMenu.map(([category, items]) => (
              <section key={category} className="space-y-2.5">
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">{category} ({items.length})</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {items.map((item) => (
                    <div key={item.id} className="surface-card p-3.5 flex gap-3 justify-between">
                      <div className="flex-1 min-w-0 space-y-1">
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
                        <p className="text-sm font-bold text-gray-900 dark:text-white font-tabular">{friendlyCurrency(item.price)}</p>
                        <p className="text-[11px] text-gray-500 line-clamp-2">{item.description}</p>
                        <p className="text-[10px] text-gray-400">~{item.prep_minutes} min prep{item.addons.length ? ` · ${item.addons.length} add-on(s)` : ''}</p>
                      </div>
                      <div className="flex flex-col items-center justify-between shrink-0 gap-2">
                        {item.image_url && <img src={item.image_url} alt={item.name} className="h-20 w-24 rounded-lg object-cover" />}
                        <Button
                          size="xs"
                          disabled={!item.is_available || !activeRest.is_open || !activeRest.is_serviceable}
                          onClick={() => {
                            if (item.addons.length > 0) {
                              setAddonModalItem(item);
                              setModalAddons([]);
                              setModalNote('');
                            } else {
                              addItemToCart(activeRest, item, [], '');
                            }
                          }}
                        >
                          {!item.is_available ? 'Sold out' : item.addons.length > 0 ? 'Customize' : 'Add +'}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))
          )}
        </div>
      )}

      {/* TAB 2: CART & CHECKOUT */}
      {tab === 'cart' && (
        <div className="max-w-3xl mx-auto space-y-4">
          {!cart || cart.items.length === 0 ? (
            <div className="surface-card p-12 text-center space-y-3">
              <ShoppingCart className="h-9 w-9 text-gray-300 mx-auto" />
              <p className="text-sm font-semibold text-gray-800 dark:text-gray-200">Your cart is empty</p>
              <Button size="sm" onClick={() => setTab('explore')}>Browse Restaurants</Button>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="surface-card p-5 space-y-4">
                <div className="flex items-start justify-between gap-2 border-b border-[var(--border-color)] pb-3">
                  <div>
                    <h2 className="text-base font-bold text-gray-900 dark:text-white">{friendlyDisplayName(cart.restaurant.name)}</h2>
                    <p className="text-xs text-gray-500">Single-restaurant cart · Prices verified on server at checkout</p>
                  </div>
                  <Button size="xs" variant="danger" onClick={() => setCart(null)}>
                    <Trash2 className="h-3.5 w-3.5" /> Clear
                  </Button>
                </div>

                {!cartStats.serviceable && (
                  <div className="rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 p-3 text-xs text-red-800 dark:text-red-200">
                    Your selected delivery location is <strong>{cartStats.distanceKm} km</strong> away, outside this restaurant’s{' '}
                    <strong>{cart.restaurant.service_radius_km} km</strong> delivery radius. Pick a closer address before checkout.
                  </div>
                )}

                <div className="space-y-3">
                  {cart.items.map((entry) => {
                    const addonObjs = entry.selectedAddonIds
                      .map((id) => entry.menuItem.addons.find((a) => a.id === id))
                      .filter(Boolean);
                    const unitPrice = entry.menuItem.price + addonObjs.reduce((s, a) => s + (a?.price ?? 0), 0);
                    return (
                      <div key={entry.key} className="flex items-start justify-between gap-3 py-2 border-b border-[var(--border-color)] last:border-0">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-gray-900 dark:text-white">{entry.menuItem.name}</p>
                          {addonObjs.length > 0 && (
                            <p className="text-[11px] text-gray-500">+ {addonObjs.map((a) => a!.name).join(', ')}</p>
                          )}
                          {entry.cookingInstructions && (
                            <p className="text-[11px] italic text-amber-700">Note: {entry.cookingInstructions}</p>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <div className="flex items-center border border-[var(--border-color)] rounded-lg">
                            <button type="button" onClick={() => updateCartQty(entry.key, -1)} className="px-2 py-1 hover:bg-[var(--bg-muted)] cursor-pointer" aria-label="Decrease">
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="px-2 text-xs font-semibold font-tabular">{entry.qty}</span>
                            <button type="button" onClick={() => updateCartQty(entry.key, 1)} className="px-2 py-1 hover:bg-[var(--bg-muted)] cursor-pointer" aria-label="Increase">
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <span className="text-sm font-semibold font-tabular w-16 text-right">
                            {friendlyCurrency(unitPrice * entry.qty)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                  <div>
                    <label htmlFor="cart-cooking-note" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Cooking instructions</label>
                    <input
                      id="cart-cooking-note"
                      value={orderCookingNote}
                      onChange={(e) => setOrderCookingNote(e.target.value)}
                      placeholder="e.g. Less spicy, no cutlery"
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs"
                    />
                  </div>
                  <div>
                    <label htmlFor="cart-delivery-note" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Delivery instructions</label>
                    <input
                      id="cart-delivery-note"
                      value={deliveryInstructions}
                      onChange={(e) => setDeliveryInstructions(e.target.value)}
                      placeholder="e.g. Ring bell twice, leave at gate"
                      className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs"
                    />
                  </div>
                </div>
              </div>

              <div className="surface-card p-5 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold text-gray-700 dark:text-gray-200">Deliver to</p>
                    <p className="text-xs text-gray-500">{deliveryLoc.formattedAddress}</p>
                  </div>
                  <Button size="xs" variant="outline" onClick={() => setTab('addresses')}>
                    Manage
                  </Button>
                </div>

                <div className="rounded-lg bg-[var(--bg-muted)]/70 p-3 space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <span>Item subtotal</span>
                    <span className="font-tabular">{friendlyCurrency(cartStats.subtotal)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Delivery charge ({cartStats.distanceKm} km)</span>
                    <span className="font-tabular">{friendlyCurrency(cartStats.deliveryFee)}</span>
                  </div>
                  <div className="flex justify-between text-sm font-bold text-gray-900 dark:text-white pt-1.5 border-t border-[var(--border-color)]">
                    <span>To Pay (simulated payment next step)</span>
                    <span className="font-tabular">{friendlyCurrency(cartStats.total)}</span>
                  </div>
                </div>

                <Button
                  className="w-full h-11"
                  disabled={busy === 'checkout' || !cartStats.serviceable}
                  onClick={() => void handleCheckout()}
                >
                  {busy === 'checkout' ? <Loader2 className="h-4 w-4 animate-spin" /> : `Place Order · ${friendlyCurrency(cartStats.total)}`}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: MY ORDERS */}
      {tab === 'orders' && (
        <div className="max-w-4xl mx-auto space-y-3">
          {ordersLoading ? (
            <div className="surface-card p-8 text-center text-sm text-gray-500">Loading your orders…</div>
          ) : orders.length === 0 ? (
            <div className="surface-card p-10 text-center space-y-2">
              <Package className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No orders yet</p>
              <Button size="sm" onClick={() => setTab('explore')}>Explore Restaurants</Button>
            </div>
          ) : (
            orders.map((order) => (
              <div key={order.id} className="surface-card p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-gray-900 dark:text-white truncate">
                      {friendlyDisplayName(order.restaurant_name)}
                    </h3>
                    <p className="text-xs text-gray-500">
                      {friendlyOrderRef(order.id)} · {friendlyRelativeTime(order.placed_at)}
                    </p>
                  </div>
                  <span className="text-sm font-bold font-tabular">{friendlyCurrency(order.total, order.currency)}</span>
                </div>

                {order.items && order.items.length > 0 && (
                  <p className="text-xs text-gray-600 dark:text-gray-300">
                    {order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}
                  </p>
                )}

                <div className="flex flex-wrap gap-2">
                  <Badge variant={statusBadgeVariant(order.status)}>{friendlyStatus(order.status)}</Badge>
                  <Badge variant={order.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                    {friendlyPayment(order.payment_status)}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-color)]">
                  <Button size="xs" onClick={() => { setSelectedOrderId(order.id); setTab('track'); }}>
                    <MapPin className="h-3 w-3" /> Track
                  </Button>
                  {order.payment_status === 'PENDING' && order.status !== 'CANCELLED' && (
                    <Button size="xs" variant="emerald" disabled={busy !== null} onClick={() => void handleConfirmPayment(order.id)}>
                      <CreditCard className="h-3 w-3" /> Confirm Payment
                    </Button>
                  )}
                  <Button size="xs" variant="outline" onClick={() => void handleOpenReceipt(order.id)}>
                    <Receipt className="h-3 w-3" /> Receipt
                  </Button>
                  {order.is_marketplace_order && (
                    <Button size="xs" variant="outline" disabled={busy !== null} onClick={() => void handleReorder(order.id)}>
                      <RotateCcw className="h-3 w-3" /> Reorder
                    </Button>
                  )}
                  {order.status === 'DELIVERED' && (
                    <Button size="xs" variant="outline" onClick={() => setReviewTarget(order)}>
                      <Star className="h-3 w-3" /> Rate Order
                    </Button>
                  )}
                  <Button size="xs" variant="outline" onClick={() => setReportOrderId(order.id)}>
                    <AlertTriangle className="h-3 w-3" /> Report Issue
                  </Button>
                  {order.status === 'PLACED' && (
                    <Button size="xs" variant="danger" disabled={busy !== null} onClick={() => void handleCancel(order.id)}>
                      Cancel
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 4: TRACK ORDER */}
      {tab === 'track' && (
        <div className="max-w-5xl mx-auto">
          {!activeOrder ? (
            <div className="surface-card p-10 text-center space-y-3">
              <MapPin className="h-8 w-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium">No order selected</p>
              <Button size="sm" onClick={() => setTab('orders')}>Go to My Orders</Button>
            </div>
          ) : (
            <div className="surface-card overflow-hidden grid grid-cols-1 lg:grid-cols-12">
              <div className="lg:col-span-5 p-5 sm:p-6 space-y-4 border-b lg:border-b-0 lg:border-r border-[var(--border-color)]">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-bold text-gray-900 dark:text-white">{friendlyStatus(activeOrder.status)}</h2>
                    <p className="text-xs text-gray-500">
                      {friendlyDisplayName(activeOrder.restaurant_name)} · {friendlyOrderRef(activeOrder.id)}
                    </p>
                  </div>
                  <Badge variant={activeOrder.payment_status === 'SUCCEEDED' ? 'emerald' : 'amber'}>
                    {friendlyPayment(activeOrder.payment_status)}
                  </Badge>
                </div>

                {activeOrder.payment_status === 'PENDING' && activeOrder.status !== 'CANCELLED' && (
                  <div className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 p-3 space-y-2">
                    <p className="text-xs text-amber-900 dark:text-amber-200">
                      Confirm simulated payment so the restaurant can begin preparing your order.
                    </p>
                    <Button size="sm" variant="emerald" className="w-full" disabled={busy !== null} onClick={() => void handleConfirmPayment(activeOrder.id)}>
                      <CreditCard className="h-3.5 w-3.5" /> Confirm Payment ({friendlyCurrency(activeOrder.total, activeOrder.currency)})
                    </Button>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-xl bg-[var(--bg-muted)] p-3">
                    <p className="text-[11px] text-gray-500 flex items-center gap-1"><Clock className="h-3 w-3" /> Est. arrival</p>
                    <p className="text-lg font-bold font-tabular">{friendlyEtaText(currentSnap?.eta.eta_seconds, activeOrder.status)}</p>
                  </div>
                  <div className="rounded-xl bg-[var(--bg-muted)] p-3">
                    <p className="text-[11px] text-gray-500">Delivery partner</p>
                    <p className="text-sm font-semibold truncate">
                      {activeOrder.status === 'DELIVERED' ? 'Delivered' : activeOrder.assigned_rider_id ? friendlyPartnerRef(activeOrder.assigned_rider_id) : 'Assigning soon'}
                    </p>
                    <p className="text-[10px] text-gray-500">
                      {currentSnap?.rider_location ? (currentSnap.rider_location.is_online ? 'Live GPS active' : 'Signal paused (>1m)') : friendlyDispatch(activeOrder.dispatch_status)}
                    </p>
                  </div>
                </div>

                {activeOrder.items && activeOrder.items.length > 0 && (
                  <div className="rounded-lg bg-[var(--bg-muted)]/60 p-3 space-y-1 text-xs">
                    <p className="font-semibold text-gray-700 dark:text-gray-200">Ordered items</p>
                    {activeOrder.items.map((i, idx) => (
                      <div key={idx} className="flex justify-between gap-2">
                        <span>{i.qty}× {i.name}</span>
                        <span className="font-tabular">{friendlyCurrency(i.price * i.qty)}</span>
                      </div>
                    ))}
                  </div>
                )}

                {activeOrder.status !== 'CANCELLED' ? (
                  <ol className="space-y-2.5 pl-1">
                    {ORDER_LIFECYCLE_STEPS.map((step, i) => {
                      const done = i <= stepIndex;
                      return (
                        <li key={step} className="flex items-center gap-3">
                          <span className={cn('h-5 w-5 rounded-full flex items-center justify-center text-[10px] font-semibold', done ? 'bg-emerald-600 text-white' : 'bg-gray-100 text-gray-400 dark:bg-gray-800')}>
                            {done ? <CheckCircle2 className="h-3 w-3" /> : i + 1}
                          </span>
                          <span className={cn('text-xs', done ? 'font-semibold text-gray-900 dark:text-white' : 'text-gray-400')}>{friendlyStatus(step)}</span>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <div className="rounded-lg bg-red-50 border border-red-200 p-3 text-xs text-red-700">This order was cancelled.</div>
                )}

                <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--border-color)]">
                  <Button size="xs" variant="outline" onClick={() => setTab('help')}><HelpCircle className="h-3.5 w-3.5" /> Get Help</Button>
                  <Button size="xs" variant="outline" onClick={() => void handleOpenReceipt(activeOrder.id)}><Receipt className="h-3.5 w-3.5" /> Receipt</Button>
                  <Button size="xs" variant="outline" onClick={() => setReportOrderId(activeOrder.id)}><AlertTriangle className="h-3.5 w-3.5" /> Report Issue</Button>
                </div>
              </div>

              <div className="lg:col-span-7 p-3 lg:p-4 bg-[var(--bg-muted)]/40">
                <DeliveryMap
                  dark={dark}
                  className="h-[360px] lg:h-full lg:min-h-[460px] w-full"
                  pickup={activeOrder.pickup}
                  dropoff={{ lat: activeOrder.delivery.lat, lng: activeOrder.delivery.lng }}
                  riderLocation={
                    currentSnap?.rider_location
                      ? { lat: currentSnap.rider_location.lat, lng: currentSnap.rider_location.lng, isOnline: currentSnap.rider_location.is_online }
                      : null
                  }
                  routeStops={currentSnap?.route_stops}
                  searching={activeOrder.status === 'READY' && !activeOrder.assigned_rider_id}
                  showFollowButton
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: SAVED ADDRESSES */}
      {tab === 'addresses' && (
        <div className="max-w-3xl mx-auto grid grid-cols-1 md:grid-cols-12 gap-5">
          <form onSubmit={(e) => void handleSaveAddress(e)} className="md:col-span-7 surface-card p-5 space-y-3">
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">Add Delivery Address</h2>
            <div className="flex gap-2">
              {(['HOME', 'WORK', 'OTHER'] as const).map((l) => (
                <Button key={l} type="button" size="xs" variant={addrLabel === l ? 'default' : 'outline'} onClick={() => setAddrLabel(l)}>
                  {l}
                </Button>
              ))}
            </div>
            <AddressPicker
              dark={dark}
              value={addrPin}
              onChange={setAddrPin}
              heightClass="h-44"
              defaultCenter={deliveryLoc}
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                value={addrHouse}
                onChange={(e) => setAddrHouse(e.target.value)}
                aria-label="House, flat, or floor"
                placeholder="House / Flat / Floor"
                className="h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs"
              />
              <input
                value={addrLandmark}
                onChange={(e) => setAddrLandmark(e.target.value)}
                aria-label="Nearby landmark"
                placeholder="Nearby landmark (optional)"
                className="h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs"
              />
            </div>
            <Button type="submit" size="sm" disabled={busy === 'save-addr'}>
              {busy === 'save-addr' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Save Address'}
            </Button>
          </form>

          <div className="md:col-span-5 space-y-2.5">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Saved ({addresses.length})</h3>
            {addresses.length === 0 ? (
              <div className="surface-card p-6 text-center text-xs text-gray-500">No saved addresses yet.</div>
            ) : (
              addresses.map((a) => (
                <div key={a.id} className="surface-card p-3.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <Badge variant={selectedAddressId === a.id ? 'emerald' : 'neutral'}>{a.label}</Badge>
                    <button
                      type="button"
                      onClick={async () => {
                        await api.deleteAddress(a.id);
                        await loadAddresses();
                      }}
                      className="text-gray-400 hover:text-red-600 cursor-pointer"
                      aria-label="Delete address"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="text-gray-800 dark:text-gray-200">{formatSavedAddress(a)}</p>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setSelectedAddressId(a.id);
                      setDeliveryLoc({ lat: a.lat, lng: a.lng, formattedAddress: formatSavedAddress(a) });
                      setTab('explore');
                    }}
                  >
                    Use for Delivery
                  </Button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 6: HELP */}
      {tab === 'help' && (
        <div className="max-w-2xl mx-auto">
          <OrderAssistantPanel
            orders={orders}
            selectedOrderId={selectedOrderId}
            onSelectOrderId={setSelectedOrderId}
          />
        </div>
      )}

      {/* TAB 7: PROFILE */}
      {tab === 'profile' && (
        <div className="max-w-lg mx-auto surface-card p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="h-12 w-12 rounded-full bg-[#FEF2F2] text-[#E23744] flex items-center justify-center text-lg font-bold">
              {friendlyDisplayName(user.name).slice(0, 1).toUpperCase()}
            </div>
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-white">{friendlyDisplayName(user.name)}</h2>
              <p className="text-xs text-gray-500">{user.email ?? 'Demo Customer Account'}</p>
            </div>
          </div>
          <div className="border-t border-[var(--border-color)] pt-4 flex items-center justify-between text-sm">
            <span className="text-gray-600 dark:text-gray-300">Appearance</span>
            <Button size="sm" variant="outline" onClick={onToggleTheme}>{dark ? 'Light Mode' : 'Dark Mode'}</Button>
          </div>
          <Button variant="danger" className="w-full" onClick={onSignOut}>Sign Out</Button>
        </div>
      )}

      {/* Add-on Customization Modal */}
      {addonModalItem && activeRest && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={() => setAddonModalItem(null)} />
          <div className="relative z-10 w-full max-w-md surface-card shadow-xl p-5 space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-gray-900 dark:text-white">{addonModalItem.name}</h3>
                <p className="text-xs text-gray-500">{friendlyCurrency(addonModalItem.price)}</p>
              </div>
              <button type="button" onClick={() => setAddonModalItem(null)} className="text-gray-400 hover:text-gray-700 cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-2">
              <p className="text-xs font-semibold text-gray-700 dark:text-gray-200">Optional Add-ons</p>
              {addonModalItem.addons.map((a) => (
                <label key={a.id} className="flex items-center justify-between rounded-lg border border-[var(--border-color)] px-3 py-2 text-xs cursor-pointer">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={!a.is_available}
                      checked={modalAddons.includes(a.id)}
                      onChange={(e) => {
                        setModalAddons((prev) =>
                          e.target.checked ? [...prev, a.id] : prev.filter((id) => id !== a.id),
                        );
                      }}
                    />
                    {a.name}
                  </span>
                  <span className="font-tabular">+{friendlyCurrency(a.price)}</span>
                </label>
              ))}
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-200 mb-1">Cooking instructions (optional)</label>
              <input
                value={modalNote}
                onChange={(e) => setModalNote(e.target.value)}
                placeholder="e.g. Less oil, extra crispy"
                className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs"
              />
            </div>
            <Button
              className="w-full"
              onClick={() => {
                addItemToCart(activeRest, addonModalItem, modalAddons, modalNote);
                setAddonModalItem(null);
              }}
            >
              Add to Cart
            </Button>
          </div>
        </div>
      )}

      {reportOrderId && (
        <IncidentReportModal orderId={reportOrderId} role="customer" onClose={() => setReportOrderId(null)} />
      )}
      {receiptModal && <ReceiptModal receipt={receiptModal} onClose={() => setReceiptModal(null)} />}
      {reviewTarget && (
        <ReviewModal
          orderId={reviewTarget.id}
          restaurantName={friendlyDisplayName(reviewTarget.restaurant_name)}
          onClose={() => setReviewTarget(null)}
          onSubmitted={() => setNotice({ tone: 'ok', text: 'Thanks for your honest review!' })}
        />
      )}
    </AppShell>
  );
}
