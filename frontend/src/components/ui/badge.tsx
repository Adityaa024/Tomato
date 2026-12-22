import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase border whitespace-nowrap',
  {
    variants: {
      variant: {
        neutral: 'bg-zinc-800/80 text-zinc-300 border-zinc-700',
        emerald: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25',
        amber: 'bg-amber-500/10 text-amber-400 border-amber-500/25',
        red: 'bg-red-500/10 text-red-400 border-red-500/25',
        blue: 'bg-blue-500/10 text-blue-400 border-blue-500/25',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
