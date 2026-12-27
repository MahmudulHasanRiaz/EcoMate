import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-[transform,background-color,color,border-color,box-shadow] duration-160 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        // Hairline border keeps a near-white / near-black tenant brand
        // primary visible on a matching surface in either theme.
        default:
          'border border-black/15 bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 dark:border-white/20',
        destructive:
          'border border-black/15 bg-danger-strong text-white shadow-xs hover:bg-danger-strong/90 focus-visible:ring-destructive/20 dark:border-white/20 dark:focus-visible:ring-destructive/40',
        outline:
          'border border-input bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50',
        secondary:
          'border border-border bg-secondary text-secondary-foreground shadow-xs hover:bg-secondary/80',
        ghost:
          'hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50',
        link: 'text-primary-ink underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-9 px-4 py-2 has-[>svg]:px-3',
        sm: 'h-8 rounded-md gap-1.5 px-3 has-[>svg]:px-2.5',
        lg: 'h-10 rounded-md px-6 has-[>svg]:px-4',
        icon: 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
)

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : 'button'
  // Icon-only buttons (§1-43 P0): an accessible name and a hover tooltip
  // are the same label — mirror whichever one the caller supplied so no
  // icon button is nameless to screen readers or unexplained on hover.
  // (Call sites with neither get an explicit aria-label; the language
  // layer translates both attributes in Bangla mode.)
  // Only defined keys: spreading aria-label={undefined} through Slot
  // would wipe an asChild link's own accessible name.
  const iconLabel: Record<string, string> = {}
  if (size === 'icon') {
    const label = props['aria-label'] ?? props.title
    if (label) {
      iconLabel['aria-label'] = label
      iconLabel.title = props.title ?? label
    }
  }

  return (
    <Comp
      data-slot='button'
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
      {...iconLabel}
    />
  )
}

export { Button, buttonVariants }
