import { useCallback, useEffect, useState } from 'react';
import { AuthGate } from '@/components/auth/AuthGate';
import { AdminApp } from '@/components/roles/AdminApp';
import { DemoAdminApp } from '@/components/roles/DemoAdminApp';
import { CustomerApp } from '@/components/roles/CustomerApp';
import { RestaurantApp } from '@/components/roles/RestaurantApp';
import { RiderApp } from '@/components/roles/RiderApp';
import { useTheme } from '@/hooks/useTheme';
import { api, setAuthExpiredHandler } from '@/lib/api';
import {
  clearEvalSandbox,
  clearSession,
  getEvalSandbox,
  getStoredToken,
  getStoredUser,
  isTokenExpiredClient,
  saveEvalSandbox,
  saveSession,
  type EvalSandboxActor,
  type EvalSandboxSession,
} from '@/lib/auth';
import type { AuthUser } from '@/types/api';

export default function App() {
  const { dark, toggleTheme } = useTheme();
  const [user, setUser] = useState<AuthUser | null>(() => {
    const token = getStoredToken();
    const stored = getStoredUser();
    if (!token || !stored || isTokenExpiredClient(token)) {
      return null;
    }
    return stored;
  });
  const [evalSandbox, setEvalSandbox] = useState<EvalSandboxSession | null>(() => getEvalSandbox());
  const [expiredMessage, setExpiredMessage] = useState<string | null>(() => {
    const token = getStoredToken();
    if (token && isTokenExpiredClient(token)) {
      clearSession();
      return 'Your session expired. Please sign in again.';
    }
    return null;
  });

  const handleAuthExpired = useCallback(() => {
    clearSession();
    setUser(null);
    setExpiredMessage('Your session expired. Please sign in again.');
  }, []);

  useEffect(() => {
    setAuthExpiredHandler(handleAuthExpired);
    return () => setAuthExpiredHandler(null);
  }, [handleAuthExpired]);

  const handleSignOut = useCallback(() => {
    clearSession();
    clearEvalSandbox();
    setEvalSandbox(null);
    setUser(null);
    setExpiredMessage(null);
  }, []);

  const handleAuthenticated = useCallback((token: string, authUser: AuthUser) => {
    // Always clear any prior demo sandbox so unrelated sessions can never switch into old demo actors.
    clearEvalSandbox();
    setEvalSandbox(null);
    saveSession(token, authUser);
    setUser(authUser);
    setExpiredMessage(null);
  }, []);

  const handleStartDemo = useCallback(
    (sandbox: EvalSandboxSession, firstToken: string, firstUser: AuthUser) => {
      saveEvalSandbox(sandbox);
      setEvalSandbox(sandbox);
      saveSession(firstToken, firstUser);
      setUser(firstUser);
      setExpiredMessage(null);
    },
    [],
  );

  const handleSwitchEvalActor = useCallback(
    async (actor: EvalSandboxActor) => {
      try {
        const profile = await api.me(actor.token);
        saveSession(actor.token, profile);
        setUser(profile);
      } catch {
        handleAuthExpired();
      }
    },
    [handleAuthExpired],
  );

  if (!user) {
    return (
      <AuthGate
        dark={dark}
        onToggleTheme={toggleTheme}
        expiredMessage={expiredMessage}
        onAuthenticated={handleAuthenticated}
        onStartDemo={handleStartDemo}
      />
    );
  }

  if (user.role === 'customer') {
    return (
      <CustomerApp
        key={user.id}
        user={user}
        dark={dark}
        onToggleTheme={toggleTheme}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  if (user.role === 'restaurant') {
    return (
      <RestaurantApp
        key={user.id}
        user={user}
        dark={dark}
        onToggleTheme={toggleTheme}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  if (user.role === 'rider') {
    return (
      <RiderApp
        key={user.id}
        user={user}
        dark={dark}
        onToggleTheme={toggleTheme}
        evalSandbox={evalSandbox}
        onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  if (user.role === 'demo_admin') {
    return (
      <DemoAdminApp
        key={user.id}
        user={user}
        dark={dark}
        onToggleTheme={toggleTheme}
        onAuthExpired={handleAuthExpired}
        onSignOut={handleSignOut}
      />
    );
  }

  return (
    <AdminApp
      key={user.id}
      user={user}
      dark={dark}
      onToggleTheme={toggleTheme}
      evalSandbox={evalSandbox}
      onSwitchEvalActor={(actor) => void handleSwitchEvalActor(actor)}
      onAuthExpired={handleAuthExpired}
      onSignOut={handleSignOut}
    />
  );
}
