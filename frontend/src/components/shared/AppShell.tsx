import React, { useState } from 'react';
import { LogOut, Moon, MoreHorizontal, Sun, X, type LucideIcon } from 'lucide-react';
import { TomatoLogo } from '@/components/shared/TomatoLogo';
import { NotificationBell } from '@/components/shared/NotificationBell';
import { Button } from '@/components/ui/button';
import { friendlyDisplayName } from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { AuthUser, StreamConnectionState } from '@/types/api';

export interface NavItem {
  id: string;
  label: string;
  Icon: LucideIcon;
  badge?: number;
}

interface AppShellProps {
  user: AuthUser;
  roleTitle: string;
  pageTitle: string;
  navItems: NavItem[];
  activeTab: string;
  onSelectTab: (id: string) => void;
  liveState?: StreamConnectionState;
  dark: boolean;
  onToggleTheme: () => void;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onSignOut: () => void;
  headerRight?: React.ReactNode;
  subHeader?: React.ReactNode;
  fullBleed?: boolean;
  children: React.ReactNode;
}

function LivePill({ state }: { state: StreamConnectionState }) {
  const isLive = state === 'live';
  const isWarn = state === 'connecting' || state === 'reconnecting';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium',
        isLive
          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
          : isWarn
            ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
            : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
      )}
    >
      <span
        className={cn(
          'h-1.5 w-1.5 rounded-full',
          isLive ? 'bg-emerald-500' : isWarn ? 'bg-amber-500' : 'bg-gray-400',
        )}
      />
      {isLive ? 'Live Updates' : isWarn ? 'Reconnecting' : 'Offline'}
    </span>
  );
}

export function AppShell({
  user,
  roleTitle,
  pageTitle,
  navItems,
  activeTab,
  onSelectTab,
  liveState,
  dark,
  onToggleTheme,
  evalSandbox,
  onSwitchEvalActor,
  onSignOut,
  headerRight,
  subHeader,
  fullBleed = false,
  children,
}: AppShellProps) {
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const needsMobileMore = navItems.length > 5;
  const mobilePrimaryItems = needsMobileMore ? navItems.slice(0, 4) : navItems;
  const mobileOverflowItems = needsMobileMore ? navItems.slice(4) : [];
  const overflowActive = mobileOverflowItems.some((item) => item.id === activeTab);
  const overflowBadgeTotal = mobileOverflowItems.reduce((sum, item) => sum + (item.badge ?? 0), 0);

  return (
    <div className="min-h-screen w-full max-w-full overflow-x-hidden flex bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-60 lg:shrink-0 bg-[var(--bg-surface)] border-r border-[var(--border-color)] sticky top-0 h-screen">
        <div className="h-16 px-5 flex items-center border-b border-[var(--border-color)]">
          <TomatoLogo />
        </div>

        <div className="px-4 pt-5 pb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500 px-2">
            {roleTitle}
          </span>
        </div>

        <nav className="flex-1 px-3 space-y-1 overflow-y-auto" aria-label={`${roleTitle} navigation`}>
          {navItems.map(({ id, label, Icon, badge }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                className={cn(
                  'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer',
                  active
                    ? 'bg-[#FEF2F2] text-[#E23744] dark:bg-red-500/15 dark:text-red-300'
                    : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#20242D] hover:text-gray-900 dark:hover:text-white',
                )}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" />
                  {label}
                </span>
                {badge !== undefined && badge > 0 && (
                  <span
                    className={cn(
                      'font-tabular rounded-full px-2 py-0.5 text-[11px] font-semibold',
                      active
                        ? 'bg-[#E23744] text-white'
                        : 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
                    )}
                  >
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-[var(--border-color)] space-y-2">
          <div className="flex items-center gap-2.5 px-2 py-1.5">
            <div className="h-8 w-8 rounded-full bg-[#FEF2F2] dark:bg-red-500/15 text-[#E23744] dark:text-red-300 flex items-center justify-center text-xs font-semibold shrink-0">
              {(friendlyDisplayName(user.name) || user.role).slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-gray-900 dark:text-white truncate">{friendlyDisplayName(user.name)}</p>
              <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                {user.role === 'demo_admin'
                  ? 'Read-Only Admin'
                  : user.role.charAt(0).toUpperCase() + user.role.slice(1).replaceAll('_', ' ')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              className="flex-1"
              onClick={onToggleTheme}
              aria-label="Toggle color theme"
            >
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              {dark ? 'Light' : 'Dark'}
            </Button>
            <Button
              size="icon"
              variant="outline"
              onClick={onSignOut}
              aria-label="Sign out"
              title="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 max-w-full flex flex-col min-h-screen overflow-x-hidden">
        {/* Top Header */}
        <header className="h-14 lg:h-16 w-full max-w-full bg-[var(--bg-surface)] border-b border-[var(--border-color)] px-2.5 sm:px-4 lg:px-6 flex items-center justify-between gap-2 sm:gap-3 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <div className="lg:hidden">
              <TomatoLogo compact />
            </div>
            <h1 className="text-base lg:text-lg font-semibold tracking-tight text-gray-900 dark:text-white truncate">
              {pageTitle}
            </h1>
            {liveState && (
              <div className="hidden sm:block">
                <LivePill state={liveState} />
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Compact Demo Role Switcher when Demo Sandbox is active */}
            {evalSandbox && (
              <div className="hidden md:flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-muted)] p-0.5">
                {evalSandbox.actors.map((actor) => {
                  const isActive =
                    (actor.role === 'customer' && user.id === actor.id) ||
                    (actor.role === 'restaurant' && user.restaurant_ids?.[0] === actor.id) ||
                    (actor.role === 'rider' && user.rider_id === actor.id);
                  const displayName =
                    actor.label === 'Rider 1'
                      ? 'Rider 1'
                      : actor.label === 'Rider 2'
                        ? 'Rider 2'
                        : actor.label;
                  return (
                    <button
                      key={`${actor.role}-${actor.id}`}
                      type="button"
                      onClick={() => onSwitchEvalActor(actor)}
                      className={cn(
                        'px-2.5 py-1 rounded-full text-xs font-medium transition-all cursor-pointer whitespace-nowrap',
                        isActive
                          ? 'bg-white dark:bg-[#171A21] text-[#E23744] shadow-xs'
                          : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white',
                      )}
                    >
                      {displayName}
                    </button>
                  );
                })}
              </div>
            )}

            {user.role !== 'demo_admin' && <NotificationBell />}
            {headerRight}

            <button
              type="button"
              onClick={onToggleTheme}
              className="lg:hidden h-8 w-8 rounded-lg border border-[var(--border-color)] flex items-center justify-center text-gray-600 dark:text-gray-300"
              aria-label="Toggle color theme"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={onSignOut}
              className="lg:hidden h-8 w-8 rounded-lg border border-[var(--border-color)] flex items-center justify-center text-gray-600 dark:text-gray-300"
              aria-label="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Mobile Demo Switcher */}
        {evalSandbox && (
          <div className="md:hidden w-full max-w-full min-w-0 bg-[var(--bg-surface)] border-b border-[var(--border-color)] px-2.5 sm:px-3 py-2 flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <span className="text-[11px] font-medium text-gray-500 shrink-0 mr-1">Demo role:</span>
            {evalSandbox.actors.map((actor) => {
              const isActive =
                (actor.role === 'customer' && user.id === actor.id) ||
                (actor.role === 'restaurant' && user.restaurant_ids?.[0] === actor.id) ||
                (actor.role === 'rider' && user.rider_id === actor.id);
              return (
                <button
                  key={`${actor.role}-${actor.id}`}
                  type="button"
                  onClick={() => onSwitchEvalActor(actor)}
                  className={cn(
                    'px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap cursor-pointer border',
                    isActive
                      ? 'bg-[#FEF2F2] text-[#E23744] border-[#E23744]/30 dark:bg-red-500/15 dark:text-red-300'
                      : 'bg-[var(--bg-muted)] text-gray-600 dark:text-gray-300 border-transparent',
                  )}
                >
                  {actor.label}
                </button>
              );
            })}
          </div>
        )}

        {subHeader}

        {/* Page Body */}
        <main
          className={cn(
            'flex-1 min-h-0',
            fullBleed ? 'relative pb-16 lg:pb-0' : 'p-4 lg:p-6 pb-24 lg:pb-8',
          )}
        >
          {children}
        </main>
      </div>

      {/* Mobile Overflow Drawer (when role has > 5 tabs, e.g. Customer Help/Profile or Restaurant Store Settings) */}
      {needsMobileMore && mobileMoreOpen && (
        <div
          className="lg:hidden fixed inset-0 z-40 bg-black/40 flex items-end"
          role="dialog"
          aria-modal="true"
          aria-label="More navigation items"
          onClick={() => setMobileMoreOpen(false)}
        >
          <div
            className="w-full bg-[var(--bg-surface)] border-t border-[var(--border-color)] rounded-t-2xl p-4 pb-20 space-y-2 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-1 pb-1">
              <span className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                More
              </span>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(false)}
                aria-label="Close menu"
                className="h-8 w-8 rounded-lg flex items-center justify-center text-gray-500 hover:bg-[var(--bg-muted)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {mobileOverflowItems.map(({ id, label, Icon, badge }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    onSelectTab(id);
                    setMobileMoreOpen(false);
                  }}
                  className={cn(
                    'w-full flex items-center justify-between gap-2.5 px-3 py-3 rounded-xl text-sm font-medium transition-colors cursor-pointer',
                    active
                      ? 'bg-[#FEF2F2] text-[#E23744] dark:bg-red-500/15 dark:text-red-300'
                      : 'text-gray-700 dark:text-gray-200 hover:bg-[var(--bg-muted)]',
                  )}
                >
                  <span className="flex items-center gap-3">
                    <Icon className="h-4 w-4 shrink-0" />
                    {label}
                  </span>
                  {badge !== undefined && badge > 0 && (
                    <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold bg-[#E23744] text-white">
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Mobile Bottom Navigation */}
      <nav
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 h-16 bg-[var(--bg-surface)] border-t border-[var(--border-color)] flex items-center justify-around px-1"
        aria-label="Mobile navigation"
      >
        {mobilePrimaryItems.map(({ id, label, Icon, badge }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                onSelectTab(id);
              }}
              className={cn(
                'relative flex flex-col items-center justify-center gap-0.5 px-2 py-1 rounded-lg min-w-[56px] text-[10px] font-medium cursor-pointer',
                active ? 'text-[#E23744]' : 'text-gray-500 dark:text-gray-400',
              )}
            >
              <div className="relative">
                <Icon className="h-5 w-5" />
                {badge !== undefined && badge > 0 && (
                  <span className="absolute -top-1.5 -right-2 h-4 min-w-[16px] px-1 rounded-full bg-[#E23744] text-white text-[9px] font-bold flex items-center justify-center">
                    {badge}
                  </span>
                )}
              </div>
              <span className="truncate max-w-[68px]">{label.replace('Available ', '').replace(' for Pickup', '')}</span>
            </button>
          );
        })}
        {needsMobileMore && (
          <button
            type="button"
            onClick={() => setMobileMoreOpen((v) => !v)}
            aria-expanded={mobileMoreOpen}
            aria-label="More navigation items"
            className={cn(
              'relative flex flex-col items-center justify-center gap-0.5 px-2 py-1 rounded-lg min-w-[56px] text-[10px] font-medium cursor-pointer',
              overflowActive || mobileMoreOpen ? 'text-[#E23744]' : 'text-gray-500 dark:text-gray-400',
            )}
          >
            <div className="relative">
              <MoreHorizontal className="h-5 w-5" />
              {overflowBadgeTotal > 0 && (
                <span className="absolute -top-1.5 -right-2 h-4 min-w-[16px] px-1 rounded-full bg-[#E23744] text-white text-[9px] font-bold flex items-center justify-center">
                  {overflowBadgeTotal}
                </span>
              )}
            </div>
            <span>More</span>
          </button>
        )}
      </nav>
    </div>
  );
}
