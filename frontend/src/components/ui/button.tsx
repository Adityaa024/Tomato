import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg text-sm font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E23744]/40 disabled:pointer-events-none disabled:opacity-50 cursor-pointer select-none',
  {
    variants: {
      variant: {
        default: 'bg-[#E23744] text-white hover:bg-[#C82333] shadow-xs',
        outline:
          'bg-white dark:bg-[#171A21] text-gray-800 dark:text-gray-100 border border-gray-200 dark:border-[#2A2F3A] hover:bg-gray-50 dark:hover:bg-[#20242D]',
        secondary:
          'bg-gray-100 dark:bg-[#20242D] text-gray-900 dark:text-gray-100 hover:bg-gray-200/80 dark:hover:bg-[#2A2F3A]',
        ghost:
          'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#20242D] hover:text-gray-900 dark:hover:text-white',
        emerald:
          'bg-emerald-600 text-white hover:bg-emerald-700 shadow-xs',
        amber:
          'bg-amber-500 text-white hover:bg-amber-600 shadow-xs',
        danger:
          'bg-white dark:bg-[#171A21] text-red-600 dark:text-red-400 border border-red-200 dark:border-red-500/30 hover:bg-red-50 dark:hover:bg-red-500/10',
      },
      size: {
        default: 'h-10 px-4 text-sm',
        sm: 'h-9 px-3.5 text-xs',
        xs: 'h-7 px-2.5 text-xs rounded-md',
        icon: 'h-9 w-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button
      ref={ref}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  ),
);
Button.displayName = 'Button';
