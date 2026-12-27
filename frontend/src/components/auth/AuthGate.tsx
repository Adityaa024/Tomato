import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Bike,
  CheckCircle2,
  Loader2,
  MapPin,
  Moon,
  Play,
  ShieldCheck,
  Store,
  Sun,
  User,
} from 'lucide-react';
import { AddressPicker, type SelectedLocation } from '@/components/shared/AddressPicker';
import { TomatoLogo } from '@/components/shared/TomatoLogo';
import { Button } from '@/components/ui/button';
import { api, API_BASE_URL, ApiError } from '@/lib/api';
import { friendlyErrorMessage } from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { EvalSandboxSession } from '@/lib/auth';
import type { AuthUser } from '@/types/api';

const DEMO_SANDBOX_HUBS = [
  { city: 'Jaipur', lat: 26.9124, lng: 75.7873 },
  { city: 'Chandigarh', lat: 30.7333, lng: 76.7794 },
  { city: 'Lucknow', lat: 26.8467, lng: 80.9462 },
  { city: 'Indore', lat: 22.7196, lng: 75.8577 },
  { city: 'Pune', lat: 18.5204, lng: 73.8567 },
  { city: 'Ahmedabad', lat: 23.0225, lng: 72.5714 },
  { city: 'Bhopal', lat: 23.2599, lng: 77.4126 },
  { city: 'Nagpur', lat: 21.1458, lng: 79.0882 },
  { city: 'Surat', lat: 21.1702, lng: 72.8311 },
  { city: 'Dehradun', lat: 30.3165, lng: 78.0322 },
  { city: 'Udaipur', lat: 24.5854, lng: 73.7125 },
  { city: 'Kochi', lat: 9.9312, lng: 76.2673 },
] as const;

interface AuthGateProps {
  dark: boolean;
  onToggleTheme: () => void;
  expiredMessage?: string | null;
  onAuthenticated: (token: string, user: AuthUser) => void;
  onStartDemo: (sandbox: EvalSandboxSession, firstToken: string, firstUser: AuthUser) => void;
}

export function AuthGate({
  dark,
  onToggleTheme,
  expiredMessage,
  onAuthenticated,
  onStartDemo,
}: AuthGateProps) {
  const [tab, setTab] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<'customer' | 'restaurant' | 'rider'>('customer');
  const [restaurantName, setRestaurantName] = useState('');
  const [restaurantLocation, setRestaurantLocation] = useState<SelectedLocation | null>(null);
  const [restaurantCuisines, setRestaurantCuisines] = useState('North Indian');
  const [submitting, setSubmitting] = useState(false);
  const [startingDemo, setStartingDemo] = useState(false);
  const [startingAdminDemo, setStartingAdminDemo] = useState(false);
  const [error, setError] = useState<string | null>(expiredMessage ?? null);
  const [serviceReady, setServiceReady] = useState<'checking' | 'online' | 'starting'>('checking');

  useEffect(() => {
    const ctrl = new AbortController();
    let timer: number | undefined;
    const check = () => {
      api
        .ready(ctrl.signal)
        .then((r) => {
          setServiceReady(r.checks.postgres && r.checks.valkey && r.checks.worker ? 'online' : 'starting');
          if (!(r.checks.postgres && r.checks.valkey && r.checks.worker)) {
            timer = window.setTimeout(check, 5000);
          }
        })
        .catch(() => {
          setServiceReady('starting');
          if (!ctrl.signal.aborted) timer = window.setTimeout(check, 5000);
        });
    };
    check();
    return () => {
      if (timer) window.clearTimeout(timer);
      ctrl.abort();
    };
  }, []);

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.login(email.trim(), password);
      onAuthenticated(res.token, res.user);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? friendlyErrorMessage(err.code, err.message, err.details)
          : 'Could not reach Tomato right now. Please wait a moment and try again.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignUp(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (role === 'restaurant' && !restaurantLocation) {
      setError('Please search for your restaurant location or place a pin on the map.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.register({
        email: email.trim(),
        password,
        name: name.trim(),
        role,
        ...(role === 'restaurant' && restaurantLocation
          ? {
              restaurant_name: restaurantName.trim() || `${name.trim()}'s Kitchen`,
              restaurant_address: restaurantLocation.formattedAddress,
              restaurant_city: restaurantLocation.city,
              cuisines: restaurantCuisines
                .split(',')
                .map((c) => c.trim())
                .filter(Boolean)
                .slice(0, 5),
              lat: restaurantLocation.lat,
              lng: restaurantLocation.lng,
            }
          : {}),
        ...(role === 'rider' ? { rider_capacity: 2 } : {}),
      });
      onAuthenticated(res.token, res.user);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? friendlyErrorMessage(err.code, err.message, err.details)
          : 'Could not create your account right now.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStartDemo() {
    setError(null);
    setStartingDemo(true);
    try {
      // Pick a well-separated demo city with a small jitter so concurrent Demo Mode users
      // never steal each other's offers (10 km dispatch radius) or collide with Delhi catalog tests.
      const hub = DEMO_SANDBOX_HUBS[Math.floor(Math.random() * DEMO_SANDBOX_HUBS.length)]!;
      const near = {
        lat: Number((hub.lat + (Math.random() - 0.5) * 0.04).toFixed(4)),
        lng: Number((hub.lng + (Math.random() - 0.5) * 0.04).toFixed(4)),
      };
      const actors = await api.spawnActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 2,
      });
      const c = actors.customers[0]!;
      const rest = actors.restaurants[0]!;
      const r1 = actors.riders[0]!;
      const r2 = actors.riders[1]!;

      const sandbox: EvalSandboxSession = {
        createdAt: new Date().toISOString(),
        near,
        actors: [
          { label: 'Customer', role: 'customer', id: c.id, token: c.token },
          { label: 'Restaurant', role: 'restaurant', id: rest.id, token: rest.token },
          { label: 'Rider 1', role: 'rider', id: r1.id, token: r1.token, capacity: r1.capacity },
          { label: 'Rider 2', role: 'rider', id: r2.id, token: r2.token, capacity: r2.capacity },
        ],
      };

      // Stock the user's OWN isolated demo restaurant via existing authenticated APIs
      // (keeps POST /api/eval/actors exact and unchanged for automated evaluators).
      const starterDishes = [
        { name: 'Butter Chicken Bowl', description: 'Slow-simmered tomato butter gravy with tandoori chicken and jeera rice.', category: 'Mains', price: 299, is_veg: false, prep_minutes: 15 },
        { name: 'Paneer Butter Masala', description: 'Soft cottage cheese cubes in rich spiced cashew-tomato gravy.', category: 'Mains', price: 269, is_veg: true, prep_minutes: 14 },
        { name: 'Hyderabadi Veg Biryani', description: 'Fragrant basmati rice layered with spiced vegetables and saffron.', category: 'Biryani', price: 249, is_veg: true, prep_minutes: 18 },
        { name: 'Crispy Smash Burger', description: 'Double toasted brioche, house slaw, and smoky tomato relish.', category: 'Burgers', price: 199, is_veg: true, prep_minutes: 12 },
        { name: 'Garlic Butter Naan (2 pcs)', description: 'Clay-oven flatbread brushed with roasted garlic butter.', category: 'Breads', price: 99, is_veg: true, prep_minutes: 8 },
        { name: 'Mango Lassi', description: 'Chilled whipped yogurt smoothie with Alphonso mango.', category: 'Drinks', price: 119, is_veg: true, prep_minutes: 5 },
      ];
      try {
        await Promise.all([
          fetch(`${API_BASE_URL}/api/restaurants/${rest.id}/settings`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({
              name: `Demo Kitchen ${rest.id.slice(0, 4).toUpperCase()}`,
              description: 'Your interactive demo kitchen — connected directly to the Restaurant and Rider 1 / Rider 2 tabs above.',
              cuisines: ['North Indian', 'Biryani', 'Burgers'],
              address: `${hub.city} Demo Zone`,
              city: hub.city,
              is_open: true,
              avg_prep_minutes: 15,
              delivery_fee: 30,
              service_radius_km: 8,
            }),
          }),
          ...starterDishes.map((dish) =>
            fetch(`${API_BASE_URL}/api/restaurants/${rest.id}/menu`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
              body: JSON.stringify({ ...dish, is_available: true }),
            }),
          ),
        ]);
      } catch {
        // Non-fatal: quick ₹499 sandbox order still works even if menu seeding is interrupted.
      }

      const profile = await api.me(c.token);
      onStartDemo(sandbox, c.token, profile);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? friendlyErrorMessage(err.code, err.message)
          : 'Demo mode is temporarily waking up. Please try again in a few seconds.',
      );
    } finally {
      setStartingDemo(false);
    }
  }

  async function handleExploreAdminDemo() {
    setError(null);
    setStartingAdminDemo(true);
    try {
      const res = await api.startDemoAdmin();
      onAuthenticated(res.token, res.user);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? friendlyErrorMessage(err.code, err.message)
          : 'Admin Demo is temporarily unavailable. Please try again shortly.',
      );
    } finally {
      setStartingAdminDemo(false);
    }
  }

  return (
    <div className="min-h-screen bg-[var(--bg-app)] flex flex-col">
      {/* Minimal Header */}
      <header className="h-16 max-w-6xl w-full mx-auto px-5 flex items-center justify-between">
        <TomatoLogo />
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-500 dark:text-gray-400">
            <span
              className={cn(
                'h-2 w-2 rounded-full',
                serviceReady === 'online' ? 'bg-emerald-500' : 'bg-amber-400',
              )}
            />
            {serviceReady === 'online' ? 'Service online' : serviceReady === 'checking' ? 'Checking status…' : 'Waking up…'}
          </span>
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="Toggle color theme"
            className="h-9 w-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] flex items-center justify-center text-gray-600 dark:text-gray-300 cursor-pointer"
          >
            {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </header>

      {/* Main Split Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-5 py-8 lg:py-16 grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-14 items-center">
        {/* Left: Clear Product Overview + Prominent Start Demo */}
        <div className="lg:col-span-6 space-y-6">
          <div className="space-y-3">
            <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-gray-900 dark:text-white leading-[1.15]">
              Real-time delivery tracking &amp; dispatch, made simple.
            </h1>
            <p className="text-base text-gray-600 dark:text-gray-300 leading-relaxed max-w-lg">
              Follow every order from kitchen confirmation to doorstep delivery across Customer, Restaurant, Rider, and Operations views — all powered by live backend updates.
            </p>
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <Button
                size="default"
                className="h-11 px-6 text-sm font-semibold rounded-xl"
                disabled={startingDemo || startingAdminDemo}
                onClick={() => void handleStartDemo()}
              >
                {startingDemo ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> Setting up demo…
                  </>
                ) : (
                  <>
                    <Play className="h-4 w-4 fill-current" /> Start Demo
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </Button>
              <Button
                size="default"
                variant="outline"
                className="h-11 px-5 text-sm font-semibold rounded-xl"
                disabled={startingDemo || startingAdminDemo}
                onClick={() => void handleExploreAdminDemo()}
              >
                {startingAdminDemo ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> Opening preview…
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-4 w-4 text-[#E23744]" /> Explore Admin Demo
                  </>
                )}
              </Button>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              No signup required · Switch Customer/Kitchen/Riders or preview live read-only operations (15-min session, no PII)
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
            {[
              { Icon: CheckCircle2, title: 'Verified payments', desc: 'Orders only start once payment clears.' },
              { Icon: MapPin, title: 'Live map tracking', desc: 'See delivery partners move with updated ETAs.' },
              { Icon: ShieldCheck, title: 'Smart matching', desc: 'Nearest free rider assigned automatically.' },
            ].map(({ Icon, title, desc }) => (
              <div key={title} className="surface-card p-3.5 space-y-1">
                <Icon className="h-4 w-4 text-[#E23744]" />
                <p className="text-xs font-semibold text-gray-900 dark:text-white">{title}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400 leading-snug">{desc}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Right: Clean White Sign In / Sign Up Card */}
        <div className="lg:col-span-6 flex justify-center lg:justify-end">
          <div className="surface-card w-full max-w-md p-6 sm:p-7 space-y-5">
            <div className="grid grid-cols-2 rounded-lg bg-[var(--bg-muted)] p-1">
              <button
                type="button"
                onClick={() => {
                  setTab('signin');
                  setError(null);
                }}
                className={cn(
                  'h-9 rounded-md text-sm font-medium transition-all cursor-pointer',
                  tab === 'signin'
                    ? 'bg-white dark:bg-[#171A21] text-gray-900 dark:text-white shadow-xs'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200',
                )}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('signup');
                  setError(null);
                }}
                className={cn(
                  'h-9 rounded-md text-sm font-medium transition-all cursor-pointer',
                  tab === 'signup'
                    ? 'bg-white dark:bg-[#171A21] text-gray-900 dark:text-white shadow-xs'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200',
                )}
              >
                Create Account
              </button>
            </div>

            {tab === 'signin' ? (
              <form onSubmit={handleSignIn} className="space-y-4">
                <div>
                  <label htmlFor="email" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                    Email address
                  </label>
                  <input
                    id="email"
                    type="email"
                    required
                    autoComplete="username"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                  />
                </div>
                <div>
                  <label htmlFor="password" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                    Password
                  </label>
                  <input
                    id="password"
                    type="password"
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                  />
                </div>

                {error && (
                  <div
                    role="alert"
                    className="rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                  >
                    {error}
                  </div>
                )}

                <Button type="submit" className="w-full h-10" disabled={submitting}>
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" /> Signing in…
                    </>
                  ) : (
                    'Sign In'
                  )}
                </Button>
                <p className="text-xs text-center text-gray-500 dark:text-gray-400">
                  We’ll take you straight to your Customer, Restaurant, Rider, or Admin workspace.
                </p>
              </form>
            ) : (
              <form onSubmit={handleSignUp} className="space-y-3.5">
                <div>
                  <span className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                    I’m joining as a
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        { id: 'customer', label: 'Customer', Icon: User },
                        { id: 'restaurant', label: 'Restaurant', Icon: Store },
                        { id: 'rider', label: 'Rider', Icon: Bike },
                      ] as const
                    ).map(({ id, label, Icon }) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setRole(id)}
                        className={cn(
                          'flex flex-col items-center gap-1 rounded-lg border py-2.5 text-xs font-medium cursor-pointer transition-all',
                          role === id
                            ? 'bg-[#FEF2F2] border-[#E23744] text-[#E23744] dark:bg-red-500/15 dark:text-red-300'
                            : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-gray-600 dark:text-gray-300 hover:bg-gray-50',
                        )}
                      >
                        <Icon className="h-4 w-4" />
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label htmlFor="signup-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Full name</label>
                  <input
                    id="signup-name"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Priya Nair"
                    className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                  />
                </div>

                <div>
                  <label htmlFor="signup-email" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Email address</label>
                  <input
                    id="signup-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="priya@example.com"
                    className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                  />
                </div>

                <div>
                  <label htmlFor="signup-password" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Password</label>
                  <input
                    id="signup-password"
                    type="password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="At least 8 characters"
                    className="w-full h-10 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                  />
                </div>

                {role === 'restaurant' && (
                  <div className="space-y-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-muted)]/50 p-3">
                    <div>
                      <label htmlFor="signup-restaurant-name" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Restaurant name</label>
                      <input
                        id="signup-restaurant-name"
                        required
                        value={restaurantName}
                        onChange={(e) => setRestaurantName(e.target.value)}
                        placeholder="Spice Garden Kitchen"
                        className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                      />
                    </div>
                    <div>
                      <label htmlFor="signup-cuisines" className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Cuisines (comma separated)</label>
                      <input
                        id="signup-cuisines"
                        value={restaurantCuisines}
                        onChange={(e) => setRestaurantCuisines(e.target.value)}
                        placeholder="North Indian, Biryani, Tandoor"
                        className="w-full h-9 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 text-xs text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E23744]/25 focus:border-[#E23744]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                        Restaurant address &amp; map pin <span className="text-[#E23744]">*</span>
                      </label>
                      <AddressPicker
                        dark={dark}
                        value={restaurantLocation}
                        onChange={setRestaurantLocation}
                        placeholder="Search restaurant street, locality, city…"
                        compact
                        heightClass="h-40"
                        showDevCoords={false}
                      />
                    </div>
                  </div>
                )}

                {error && (
                  <div
                    role="alert"
                    className="rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 px-3 py-2.5 text-xs text-red-700 dark:text-red-300"
                  >
                    {error}
                  </div>
                )}

                <Button type="submit" className="w-full h-10" disabled={submitting}>
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" /> Creating account…
                    </>
                  ) : (
                    `Create ${role} account`
                  )}
                </Button>
              </form>
            )}
            <div className="pt-3 border-t border-[var(--border-color)] flex items-center justify-between text-[11px] text-gray-500 dark:text-gray-400">
              <span>Evaluating the backend API?</span>
              <a
                href="/docs"
                target="_blank"
                rel="noreferrer"
                className="font-medium text-[#E23744] hover:underline"
              >
                OpenAPI Docs (/docs)
              </a>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
