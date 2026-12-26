import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * Route-level loading skeleton that matches the shell layout (header
 * row, title/actions, stat cards, table rows) so navigation never shows
 * a stale page under a new URL, a blank pane, or layout shift when data
 * lands. If loading runs past `timeoutMs` it stops pretending and
 * offers Retry (when the caller wires one) instead of spinning forever
 * — e.g. Billing Usage stuck loading (audit 2026-12-26).
 */
export function RouteSkeleton({
  label = 'Loading…',
  timeoutMs = 15000,
  onRetry,
}: {
  label?: string
  timeoutMs?: number
  onRetry?: () => void
}) {
  const [timedOut, setTimedOut] = useState(false)
  useEffect(() => {
    const id = setTimeout(() => setTimedOut(true), timeoutMs)
    return () => clearTimeout(id)
  }, [timeoutMs])

  if (timedOut) {
    return (
      <div
        role='alert'
        className='flex flex-col items-center gap-2 px-4 py-12 text-center'
      >
        <p className='text-sm font-medium'>This is taking longer than usual.</p>
        <p className='text-xs text-muted-foreground'>
          Check your connection, then try again.
        </p>
        {onRetry && (
          <Button variant='outline' size='sm' className='mt-1' onClick={onRetry}>
            Retry
          </Button>
        )}
      </div>
    )
  }

  return (
    <div role='status' aria-label={label} aria-busy='true' className='space-y-3 p-3 sm:p-4'>
      <span className='sr-only'>{label}</span>
      <div className='flex items-center justify-between gap-3'>
        <Skeleton className='h-6 w-40' />
        <Skeleton className='h-8 w-28' />
      </div>
      <div className='grid grid-cols-2 gap-3 lg:grid-cols-4'>
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className='h-20' />
        ))}
      </div>
      <div className='space-y-2 rounded-md border border-border bg-surface p-3'>
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className='h-8 w-full' />
        ))}
      </div>
    </div>
  )
}
