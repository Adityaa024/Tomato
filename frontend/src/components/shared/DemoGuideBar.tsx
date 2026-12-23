import { ArrowRight, Check } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { EvalSandboxActor, EvalSandboxSession } from '@/lib/auth';

interface DemoGuideBarProps {
  currentRole: string;
  sandbox: EvalSandboxSession;
  onSwitch: (actor: EvalSandboxActor) => void;
  activeStepIndex?: number;
}

const STEPS: Array<{ label: string; targetRole: 'customer' | 'restaurant' | 'rider' }> = [
  { label: '1. Place Order', targetRole: 'customer' },
  { label: '2. Confirm Payment', targetRole: 'customer' },
  { label: '3. Kitchen Prepares', targetRole: 'restaurant' },
  { label: '4. Rider Accepts', targetRole: 'rider' },
  { label: '5. Live Tracking', targetRole: 'customer' },
  { label: '6. Delivered', targetRole: 'rider' },
];

export function DemoGuideBar({ currentRole, sandbox, onSwitch, activeStepIndex }: DemoGuideBarProps) {
  const inferredIndex =
    activeStepIndex !== undefined
      ? activeStepIndex
      : currentRole === 'restaurant'
        ? 2
        : currentRole === 'rider'
          ? 3
          : 0;
  return (
    <div className="w-full max-w-full min-w-0 bg-amber-50/80 dark:bg-amber-500/10 border-b border-amber-200/80 dark:border-amber-500/20 px-2.5 sm:px-4 lg:px-6 py-2 flex items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <span className="text-[11px] font-semibold text-amber-900 dark:text-amber-300 shrink-0 mr-1">
        Guided Demo:
      </span>
      {STEPS.map((step, i) => {
        const actor = sandbox.actors.find((a) => a.role === step.targetRole);
        const active = i === inferredIndex;
        const done = i < inferredIndex;
        return (
          <div key={step.label} className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => actor && onSwitch(actor)}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer',
                active
                  ? 'bg-amber-600 text-white'
                  : done
                    ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-500/30'
                    : 'bg-white dark:bg-[#171A21] text-amber-900 dark:text-amber-200 border border-amber-200 dark:border-amber-500/30 hover:bg-amber-100/70',
              )}
            >
              {done && <Check className="h-3 w-3" />}
              {step.label}
            </button>
            {i < STEPS.length - 1 && (
              <ArrowRight className="h-3 w-3 text-amber-500/70 shrink-0" />
            )}
          </div>
        );
      })}
    </div>
  );
}
