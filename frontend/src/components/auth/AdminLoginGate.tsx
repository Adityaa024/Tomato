import React, { useEffect, useState } from 'react';
import { Activity, AlertCircle, Lock, Loader2, Server } from 'lucide-react';
import { api, API_BASE_URL, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import type { AuthUser } from '@/types/api';

interface AdminLoginGateProps {
  expiredMessage?: string | null;
  onAuthenticated: (token: string, user: AuthUser) => void;
}

export function AdminLoginGate({ expiredMessage, onAuthenticated }: AdminLoginGateProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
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
        setHealthState(res.checks.postgres && res.checks.valkey && res.checks.worker ? 'ready' : 'degraded');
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

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.login(email.trim(), password);
      if (res.user.role !== 'admin') {
        setError('This console requires an admin role account. Provision via scripts/create-admin.ts.');
        return;
      }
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

  return (
    <div className="min-h-screen w-full bg-[#09090B] text-zinc-100 flex items-center justify-center p-4">
      <div className="w-full max-w-sm border border-[#27272A] bg-[#18181B] rounded-lg p-6">
        <div className="flex items-center gap-2.5 mb-5">
          <div className="h-8 w-8 rounded-md bg-zinc-900 border border-[#27272A] flex items-center justify-center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="9" stroke="#10B981" strokeWidth="1.75" strokeDasharray="4 2.5" />
              <circle cx="12" cy="12" r="3.5" fill="#10B981" />
              <path d="M12 3v3M12 18v3M3 12h3M18 12h3" stroke="#52525B" strokeWidth="1.5" />
            </svg>
          </div>
          <div>
            <h1 className="text-sm font-semibold tracking-tight text-zinc-100">Tomato Live</h1>
            <p className="text-[11px] text-zinc-400">Dispatch Control Tower</p>
          </div>
        </div>

        <div className="mb-4 flex items-center justify-between rounded-md border border-[#27272A] bg-[#09090B] px-3 py-2 text-[11px]">
          <div className="flex items-center gap-1.5 text-zinc-400 min-w-0">
            <Server className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            <span className="truncate font-mono-tabular text-[10px]">{API_BASE_URL.replace(/^https?:\/\//, '')}</span>
          </div>
          <span
            className={
              healthState === 'ready'
                ? 'text-emerald-400 flex items-center gap-1 shrink-0 font-medium'
                : healthState === 'checking'
                  ? 'text-amber-400 flex items-center gap-1 shrink-0'
                  : 'text-red-400 flex items-center gap-1 shrink-0'
            }
          >
            <span
              className={
                healthState === 'ready'
                  ? 'h-1.5 w-1.5 rounded-full bg-emerald-400'
                  : healthState === 'checking'
                    ? 'h-1.5 w-1.5 rounded-full bg-amber-400'
                    : 'h-1.5 w-1.5 rounded-full bg-red-400'
              }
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

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label htmlFor="admin-email" className="block text-[11px] font-medium text-zinc-300 mb-1">
              Admin Email
            </label>
            <input
              id="admin-email"
              type="email"
              required
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="ops@tomato.local"
              className="w-full h-9 rounded-md border border-[#27272A] bg-[#09090B] px-3 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
            />
          </div>

          <div>
            <label htmlFor="admin-password" className="block text-[11px] font-medium text-zinc-300 mb-1">
              Password
            </label>
            <input
              id="admin-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••••••"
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

          <Button
            type="submit"
            variant="default"
            className="w-full h-9 text-xs font-medium"
            disabled={submitting}
          >
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Authenticating…
              </>
            ) : (
              <>
                <Lock className="h-3.5 w-3.5" /> Sign In to Control Tower
              </>
            )}
          </Button>
        </form>

        <div className="mt-4 pt-3 border-t border-[#27272A] flex items-center justify-between text-[10px] text-zinc-500">
          <span className="flex items-center gap-1">
            <Activity className="h-3 w-3" /> HS256 JWT · Role Guarded
          </span>
          <a
            href={`${API_BASE_URL}/docs`}
            target="_blank"
            rel="noreferrer"
            className="text-zinc-400 hover:text-zinc-200 underline underline-offset-2"
          >
            OpenAPI /docs
          </a>
        </div>
      </div>
    </div>
  );
}
