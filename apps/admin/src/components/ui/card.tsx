import * as React from 'react'
import { PageInfo } from '@/components/page-info'
import { cn } from '@/lib/utils'

function Card({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card'
      className={cn(
        'flex flex-col gap-4 rounded-lg border bg-card bg-[linear-gradient(150deg,color-mix(in_srgb,var(--primary)_16%,var(--card)),color-mix(in_srgb,var(--primary)_5%,var(--card))_55%,var(--card))] py-4 sm:py-5 text-card-foreground shadow-card',
        className
      )}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-header'
      className={cn(
        '@container/card-header grid auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 px-4 sm:px-6 has-data-[slot=card-action]:grid-cols-[1fr_auto] [.border-b]:pb-6',
        className
      )}
      {...props}
    />
  )
}

function CardTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-title'
      className={cn('leading-none font-semibold', className)}
      {...props}
    />
  )
}

/**
 * Explanatory card descriptions live behind an info (i) affordance, not as
 * visible text under every title (owner UX rule: text reduction, clean
 * minimal admin). Plain-string descriptions collapse to the icon; the text
 * stays in the tooltip and for screen readers. Dynamic/data children
 * (counts, names, interpolated values) and `visible` descriptions render
 * as before.
 */
function CardDescription({
  className,
  children,
  visible,
  ...props
}: React.ComponentProps<'div'> & { visible?: boolean }) {
  const text =
    typeof children === 'string'
      ? children.trim()
      : Array.isArray(children) &&
          children.every((c) => typeof c === 'string')
        ? children.join('').trim()
        : null
  if (!visible && text && text.length >= 20) {
    return (
      <div data-slot='card-description' data-collapsed='true' className={cn('flex', className)} {...props}>
        <PageInfo text={text} className='[&_svg]:h-3.5 [&_svg]:w-3.5' />
        <span className='sr-only'>{text}</span>
      </div>
    )
  }
  return (
    <div
      data-slot='card-description'
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    >
      {children}
    </div>
  )
}

function CardAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-action'
      className={cn(
        'col-start-2 row-span-2 row-start-1 self-start justify-self-end',
        className
      )}
      {...props}
    />
  )
}

function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-content'
      className={cn('px-4 sm:px-5', className)}
      {...props}
    />
  )
}

function CardFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='card-footer'
      className={cn('flex items-center px-4 sm:px-6 [.border-t]:pt-6', className)}
      {...props}
    />
  )
}

export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
}
