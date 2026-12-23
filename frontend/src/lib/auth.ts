import type { AuthUser } from '@/types/api';

const TOKEN_KEY = 'tomato_live_token';
const USER_KEY = 'tomato_live_user';
const LEGACY_TOKEN_KEY = 'tomato_live_admin_token';
const LEGACY_USER_KEY = 'tomato_live_admin_user';
const EVAL_SANDBOX_KEY = 'tomato_live_eval_sandbox';

export interface EvalSandboxActor {
  label: string;
  role: 'customer' | 'restaurant' | 'rider';
  id: string;
  token: string;
  capacity?: number;
}

export interface EvalSandboxSession {
  createdAt: string;
  near?: { lat: number; lng: number };
  actors: EvalSandboxActor[];
}

export function getStoredToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(LEGACY_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getStoredUser(): AuthUser | null {
  try {
    const raw = sessionStorage.getItem(USER_KEY) ?? sessionStorage.getItem(LEGACY_USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

export function saveSession(token: string, user: AuthUser): void {
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(USER_KEY, JSON.stringify(user));
  if (user.role === 'admin') {
    sessionStorage.setItem(LEGACY_TOKEN_KEY, token);
    sessionStorage.setItem(LEGACY_USER_KEY, JSON.stringify(user));
  } else {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
    sessionStorage.removeItem(LEGACY_USER_KEY);
  }
}

export function clearSession(): void {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
  sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  sessionStorage.removeItem(LEGACY_USER_KEY);
}

export function getEvalSandbox(): EvalSandboxSession | null {
  try {
    const raw = sessionStorage.getItem(EVAL_SANDBOX_KEY);
    return raw ? (JSON.parse(raw) as EvalSandboxSession) : null;
  } catch {
    return null;
  }
}

export function saveEvalSandbox(session: EvalSandboxSession): void {
  sessionStorage.setItem(EVAL_SANDBOX_KEY, JSON.stringify(session));
}

export function clearEvalSandbox(): void {
  sessionStorage.removeItem(EVAL_SANDBOX_KEY);
}

/** UI-only expiry check; the backend always verifies signature & claims authoritatively. */
export function isTokenExpiredClient(token: string | null): boolean {
  if (!token) return true;
  const parts = token.split('.');
  if (parts.length !== 3) return true;
  try {
    const payload = JSON.parse(atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as {
      exp?: number;
    };
    if (typeof payload.exp !== 'number') return false;
    return Math.floor(Date.now() / 1000) >= payload.exp;
  } catch {
    return true;
  }
}
