import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Bike,
  FlaskConical,
  Loader2,
  Lock,
  Server,
  Store,
  User,
  UserPlus,
} from 'lucide-react';
import { api, API_BASE_URL, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { EvalSandboxSession } from '@/lib/auth';
import type { AuthUser } from '@/types/api';

interface AuthGateProps {
  expiredMessage?: string | null;
  onAuthenticated: (token: string, user: AuthUser) => void;
  onStartEvalSandbox: (sandbox: EvalSandboxSession, firstToken: string, firstUser: AuthUser) => void;
}

type AuthTab = 'login' | 'register';
type RegisterRole = 'customer' | 'restaurant' | 'rider';

export function AuthGate({
  expiredMessage,
  onAuthenticated,
  onStartEvalSandbox,
}: AuthGateProps) {
  const [tab, setTab] = useState<AuthTab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [regRole, setRegRole] = useState<RegisterRole>('customer');
  const [restaurantName, setRestaurantName] = useState('');
  const [riderCapacity, setRiderCapacity] = useState(2);

  const [submitting, setSubmitting] = useState(false);
  const [launchingEval, setLaunchingEval] = useState(false);
  const [error, setError] = useState<string | null>(expiredMessage ?? null);
  const [healthState, setHealthState] = useState<'checking' | 'ready' | 'degraded' | 'offline'>('checking');
  const [workerOk, setWorkerOk] = useState<boolean | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    api
      .ready(ctrl.signal)
      .then((res) => {
        if (!active) return;
        setWorkerOk(res.checks.worker);
        setHealthState(
          res.checks.postgres && res.checks.valkey && res.checks.worker ? 'ready' : 'degraded',
        );
      })
      .catch(() => {
        if (!active) return;
        setHealthState('offline');
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, []);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.login(email.trim(), password);
      onAuthenticated(res.token, res.user);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Unable to reach backend. If on Render free tier, wait ~30s for wake-up and retry.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.register({
        email: email.trim(),
        password,
        name: name.trim(),
        role: regRole,
        ...(regRole === 'restaurant'
          ? {
              restaurant_name: restaurantName.trim() || `${name.trim()} Kitchen`,
              lat: 28.6139,
              lng: 77.209,
            }
          : {}),
        ...(regRole === 'rider' ? { rider_capacity: riderCapacity } : {}),
      });
      onAuthenticated(res.token, res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Registration failed.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLaunchEvalSandbox() {
    setError(null);
    setLaunchingEval(true);
    try {
      const provisioned = await api.spawnActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });
      const customer = provisioned.customers[0]!;
      const restaurant = provisioned.restaurants[0]!;
      const rider1 = provisioned.riders[0]!;
      const rider2 = provisioned.riders[1]!;

      const sandbox: EvalSandboxSession = {
        createdAt: new Date().toISOString(),
        actors: [
          { label: 'Customer', role: 'customer', id: customer.id, token: customer.token },
          { label: 'Restaurant', role: 'restaurant', id: restaurant.id, token: restaurant.token },
          {
            label: 'Rider 1',
            role: 'rider',
            id: rider1.id,
            token: rider1.token,
            capacity: rider1.capacity,
          },
          {
            label: 'Rider 2',
            role: 'rider',
            id: rider2.id,
            token: rider2.token,
            capacity: rider2.capacity,
          },
        ],
      };

      const profile = await api.me(customer.token);
      onStartEvalSandbox(sandbox, customer.token, profile);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? `${err.code}: ${err.message}`
          : 'Failed to launch Evaluation Mode. Verify ENABLE_EVAL_HOOKS=true on backend.',
      );
    } finally {
      setLaunchingEval(false);
    }
  }

  return (
    <div className="min-h-screen w-full bg-[#09090B] text-zinc-100 flex items-center justify-center p-4">
      <div className="w-full max-w-md border border-[#27272A] bg-[#18181B] rounded-lg p-6 space-y-4">
        {/* Brand Header */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-md bg-zinc-900 border border-[#27272A] flex items-center justify-center">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="9" stroke="#10B981" strokeWidth="1.75" strokeDasharray="4 2.5" />
                <circle cx="12" cy="12" r="3.5" fill="#10B981" />
                <path d="M12 3v3M12 18v3M3 12h3M18 12h3" stroke="#52525B" strokeWidth="1.5" />
              </svg>
            </div>
            <div>
              <h1 className="text-sm font-semibold tracking-tight text-zinc-100">Tomato Live</h1>
              <p className="text-[11px] text-zinc-400">Multi-Role Dispatch Platform</p>
            </div>
          </div>

          <span
            className={cn(
              'inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#09090B] px-2 py-0.5 text-[10px] font-medium',
              healthState === 'ready'
                ? 'text-emerald-400'
                : healthState === 'checking'
                  ? 'text-amber-400'
                  : 'text-red-400',
            )}
          >
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                healthState === 'ready'
                  ? 'bg-emerald-400'
                  : healthState === 'checking'
                    ? 'bg-amber-400'
                    : 'bg-red-400',
              )}
            />
            {healthState === 'ready'
              ? workerOk
                ? 'Ready'
                : 'No Worker'
              : healthState === 'checking'
                ? 'Waking…'
                : healthState === 'degraded'
                  ? 'Degraded'
                  : 'Offline'}
          </span>
        </div>

        {/* Backend endpoint strip */}
        <div className="flex items-center justify-between rounded-md border border-[#27272A] bg-[#09090B] px-3 py-1.5 text-[10px] text-zinc-400">
          <span className="flex items-center gap-1.5 min-w-0">
            <Server className="h-3 w-3 shrink-0 text-zinc-500" />
            <span className="truncate font-mono-tabular">{API_BASE_URL.replace(/^https?:\/\//, '')}</span>
          </span>
          <a
            href={`${API_BASE_URL}/docs`}
            target="_blank"
            rel="noreferrer"
            className="text-zinc-300 hover:text-white underline underline-offset-2 shrink-0 ml-2"
          >
            /docs
          </a>
        </div>

        {/* Tabs: Sign In / Register */}
        <div className="grid grid-cols-2 gap-1 rounded-md bg-[#09090B] p-1 border border-[#27272A]">
          <button
            type="button"
            onClick={() => {
              setTab('login');
              setError(null);
            }}
            className={cn(
              'h-7 rounded text-[11px] font-medium transition-colors cursor-pointer',
              tab === 'login' ? 'bg-[#18181B] text-zinc-100 border border-[#27272A]' : 'text-zinc-400 hover:text-zinc-200',
            )}
          >
            Sign In (All Roles)
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('register');
              setError(null);
            }}
            className={cn(
              'h-7 rounded text-[11px] font-medium transition-colors cursor-pointer',
              tab === 'register' ? 'bg-[#18181B] text-zinc-100 border border-[#27272A]' : 'text-zinc-400 hover:text-zinc-200',
            )}
          >
            Create Account
          </button>
        </div>

        {tab === 'login' ? (
          <form onSubmit={handleLogin} className="space-y-3">
            <div>
              <label htmlFor="auth-email" className="block text-[11px] font-medium text-zinc-300 mb-1">
                Email
              </label>
              <input
                id="auth-email"
                type="email"
                required
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@tomato.local"
                className="w-full h-9 rounded-md border border-[#27272A] bg-[#09090B] px-3 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
              />
            </div>
            <div>
              <label htmlFor="auth-password" className="block text-[11px] font-medium text-zinc-300 mb-1">
                Password
              </label>
              <input
                id="auth-password"
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full h-9 rounded-md border border-[#27272A] bg-[#09090B] px-3 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
              />
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <Button type="submit" variant="default" className="w-full h-9" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Authenticating…
                </>
              ) : (
                <>
                  <Lock className="h-3.5 w-3.5" /> Sign In
                </>
              )}
            </Button>
            <p className="text-[10px] text-zinc-500 text-center">
              Redirects automatically to your authorized Customer, Restaurant, Rider, or Admin dashboard.
            </p>
          </form>
        ) : (
          <form onSubmit={handleRegister} className="space-y-3">
            <div className="grid grid-cols-3 gap-1.5">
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
                  onClick={() => setRegRole(id)}
                  className={cn(
                    'flex flex-col items-center gap-1 rounded-md border py-2 text-[11px] font-medium cursor-pointer transition-colors',
                    regRole === id
                      ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
                      : 'bg-[#09090B] border-[#27272A] text-zinc-400 hover:text-zinc-200',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] text-zinc-400 mb-1">Full Name</label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Alex Sharma"
                  className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
              </div>
              <div>
                <label className="block text-[10px] text-zinc-400 mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="alex@example.com"
                  className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-[10px] text-zinc-400 mb-1">Password (min 8 chars)</label>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs text-zinc-100 focus:outline-none focus:border-zinc-500"
              />
            </div>

            {regRole === 'restaurant' && (
              <div>
                <label className="block text-[10px] text-zinc-400 mb-1">Restaurant Name</label>
                <input
                  value={restaurantName}
                  onChange={(e) => setRestaurantName(e.target.value)}
                  placeholder="Central Kitchen"
                  className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
              </div>
            )}

            {regRole === 'rider' && (
              <div>
                <label className="block text-[10px] text-zinc-400 mb-1">Carrying Capacity (1–4)</label>
                <input
                  type="number"
                  min={1}
                  max={4}
                  value={riderCapacity}
                  onChange={(e) => setRiderCapacity(Math.min(4, Math.max(1, Number(e.target.value) || 2)))}
                  className="w-full h-8 rounded-md border border-[#27272A] bg-[#09090B] px-2.5 text-xs font-mono-tabular text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <Button type="submit" variant="emerald" className="w-full h-9" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Creating…
                </>
              ) : (
                <>
                  <UserPlus className="h-3.5 w-3.5" /> Create {regRole} Account
                </>
              )}
            </Button>
            <p className="text-[10px] text-zinc-500 text-center">
              Public signup cannot create admin accounts (provisioned securely via CLI).
            </p>
          </form>
        )}

        {/* Interactive Evaluation Mode Launcher */}
        <div className="pt-3 border-t border-[#27272A] space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-400 flex items-center gap-1.5">
              <FlaskConical className="h-3.5 w-3.5" /> Evaluation Mode (No Admin Needed)
            </span>
          </div>
          <p className="text-[10px] text-zinc-400 leading-relaxed">
            Provisions real persisted actors via <code className="font-mono-tabular text-zinc-300">POST /api/eval/actors</code> (1 Customer, 1 Restaurant, 2 Riders with capacity 2) and lets you switch between their authentic JWT sessions to walk the complete lifecycle.
          </p>
          <Button
            type="button"
            variant="amber"
            className="w-full h-9"
            disabled={launchingEval}
            onClick={() => void handleLaunchEvalSandbox()}
          >
            {launchingEval ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Provisioning Real Actors…
              </>
            ) : (
              <>
                <FlaskConical className="h-3.5 w-3.5" /> Launch Interactive Eval Sandbox
              </>
            )}
          </Button>
        </div>

        <div className="flex items-center justify-center text-[10px] text-zinc-500 gap-1.5">
          <Activity className="h-3 w-3" /> HS256 JWT · Backend-enforced RBAC &amp; Ownership
        </div>
      </div>
    </div>
  );
}
