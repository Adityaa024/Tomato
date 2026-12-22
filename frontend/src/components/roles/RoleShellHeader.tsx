import { Bike, LogOut, Store, User } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, shortId } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';
import type { AuthUser } from '@/types/api';

interface RoleShellHeaderProps {
  user: AuthUser;
  subtitle?: string;
  evalSandbox: EvalSandboxSession | null;
  onSwitchEvalActor: (actor: EvalSandboxActor) => void;
  onSignOut: () => void;
  rightSlot?: React.ReactNode;
}

export function RoleShellHeader({
  user,
  subtitle,
  evalSandbox,
  onSwitchEvalActor,
  onSignOut,
  rightSlot,
}: RoleShellHeaderProps) {
  const RoleIcon = user.role === 'rider' ? Bike : user.role === 'restaurant' ? Store : User;
  const roleVariant =
    user.role === 'rider' ? 'blue' : user.role === 'restaurant' ? 'amber' : 'emerald';

  return (
    <header className="min-h-[52px] w-full shrink-0 border-b border-[#27272A] bg-[#18181B] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 z-20">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="h-7 w-7 rounded-md bg-[#09090B] border border-[#27272A] flex items-center justify-center shrink-0">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9" stroke="#10B981" strokeWidth="1.75" strokeDasharray="4 2.5" />
            <circle cx="12" cy="12" r="3.5" fill="#10B981" />
          </svg>
        </div>
        <div className="leading-none min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-semibold text-zinc-100">Tomato Live</span>
            <Badge variant={roleVariant}>
              <RoleIcon className="h-2.5 w-2.5" />
              {user.role}
            </Badge>
          </div>
          <div className="text-[10px] text-zinc-400 font-mono-tabular truncate mt-0.5">
            {subtitle ?? `${user.name} · ${shortId(user.rider_id ?? user.restaurant_ids?.[0] ?? user.id)}`}
          </div>
        </div>
      </div>

      {/* Interactive Eval Sandbox JWT Switcher (only shown when real eval actors exist) */}
      {evalSandbox && (
        <div className="flex items-center gap-1 rounded-md border border-amber-500/30 bg-[#09090B] p-0.5 overflow-x-auto">
          <span className="px-1.5 text-[9px] font-semibold uppercase tracking-wider text-amber-400 shrink-0">
            Eval
          </span>
          {evalSandbox.actors.map((actor) => {
            const active =
              (actor.role === 'customer' && user.id === actor.id) ||
              (actor.role === 'restaurant' && user.restaurant_ids?.[0] === actor.id) ||
              (actor.role === 'rider' && user.rider_id === actor.id);
            return (
              <button
                key={`${actor.role}-${actor.id}`}
                type="button"
                onClick={() => onSwitchEvalActor(actor)}
                className={cn(
                  'px-2 py-0.5 rounded text-[10px] font-medium whitespace-nowrap transition-colors cursor-pointer',
                  active
                    ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent',
                )}
              >
                {actor.label}
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-1.5">
        {rightSlot}
        <Button size="icon" variant="ghost" onClick={onSignOut} aria-label="Sign out" title="Sign out">
          <LogOut className="h-3.5 w-3.5" />
        </Button>
      </div>
    </header>
  );
}
