import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const badgeVariants = cva(
  'inline-flex items-center justify-center rounded-full border px-2 py-0.5 text-xs font-medium w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 gap-1 [&>svg]:pointer-events-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive transition-[color,box-shadow] overflow-hidden',
  {
    variants: {
      variant: {
        default:
          'border-black/15 bg-primary text-primary-foreground [a&]:hover:bg-primary/90 dark:border-white/20',
        secondary:
          'border-border bg-secondary text-secondary-foreground [a&]:hover:bg-secondary/90',
        destructive:
          'border-black/15 bg-danger-strong text-white [a&]:hover:bg-danger-strong/90 focus-visible:ring-destructive/20 dark:border-white/20 dark:focus-visible:ring-destructive/40',
        outline:
          'text-foreground [a&]:hover:bg-accent [a&]:hover:text-accent-foreground',
        success:
          'border-success-border bg-success-soft text-success-ink',
        danger:
          'border-danger-border bg-danger-soft text-danger-ink',
        warning:
          'border-warning-border bg-warning-soft text-warning-ink',
        info:
          'border-info-border bg-info-soft text-info-ink',
        muted:
          'border-border bg-muted text-muted-foreground',
        violet:
          'border-accent-violet-border bg-accent-violet-soft text-accent-violet-ink',
        cyan:
          'border-accent-cyan-border bg-accent-cyan-soft text-accent-cyan-ink',
        pink:
          'border-accent-pink-border bg-accent-pink-soft text-accent-pink-ink',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

function Badge({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<'span'> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'span'

  return (
    <Comp
      data-slot='badge'
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
