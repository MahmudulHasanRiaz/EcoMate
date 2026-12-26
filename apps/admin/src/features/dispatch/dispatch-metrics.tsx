import { Skeleton } from '@/components/ui/skeleton'
import { RefreshCw } from 'lucide-react'
import { classifyApiError } from '@/lib/api-error'
import { cn } from '@/lib/utils'
import { getCourierColor, DISPATCH_STATUSES } from './data/data'
import { useDispatchMetrics } from './hooks'

/** Human label for a dispatch status code — never a raw enum in the strip. */
const statusLabel = (s: string) =>
  DISPATCH_STATUSES.find((d) => d.value === s)?.label ??
  s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ')

/**
 * Compact overview strip (owner rework, 2026-11-02): one slim row of
 * figures that follows the SAME filters as the list — pick a courier or
 * a status and every number re-scopes to that selection. Replaces the
 * old grid of tall global-only cards that sat above the filters it
 * ignored.
 */
export function DispatchMetrics({
  params,
  filtered,
  suppressError,
}: {
  params?: any
  filtered?: boolean
  /** List already shows the single error+retry; don't stack a second one. */
  suppressError?: boolean
}) {
  const { data, isLoading, isError, error, refetch } = useDispatchMetrics(params)

  if (isLoading) {
    return (
      <div className='flex items-center gap-1.5 overflow-x-auto pb-0.5'>
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className='h-7 w-24 shrink-0 rounded-[4px]' />
        ))}
      </div>
    )
  }

  // A metrics failure must not silently blank the strip while the table
  // below still shows rows — show an explicit retryable chip instead.
  if (isError && !data && !suppressError) {
    return (
      <div className='flex flex-wrap items-center gap-2'>
        <span className='inline-flex h-8 items-center gap-2 rounded-[4px] border border-destructive/40 bg-destructive/5 px-3 text-sm text-destructive'>
          {classifyApiError(error).message}
          <button
            type='button'
            onClick={() => refetch()}
            className='inline-flex items-center gap-1 font-semibold underline-offset-2 hover:underline'
          >
            <RefreshCw className='h-3 w-3' /> Retry
          </button>
        </span>
      </div>
    )
  }

  if (!data) return null // error (if any) is the list's single banner

  const courierCounts = data.byCourier ?? []
  const statusCounts = (data.byStatus ?? []).filter((s) => s.count > 0)

  return (
    <div
      aria-label='Dispatch overview'
      className='flex items-center gap-1.5 overflow-x-auto pb-0.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
    >
      <span className='inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[4px] border bg-card px-2.5 text-xs sm:text-sm'>
        <span className='whitespace-nowrap text-muted-foreground'>
          {filtered ? 'Filtered total' : 'Total dispatches'}
        </span>
        <span className='font-bold tabular-nums'>{data.total}</span>
      </span>
      {courierCounts.map(({ courier, count }) => (
        <span
          key={courier}
          className='inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] border bg-card px-2.5 text-xs sm:text-sm'
        >
          <span
            className='h-2 w-2 rounded-full'
            style={{ backgroundColor: getCourierColor(courier) || '#6b7280' }}
          />
          <span className='capitalize text-muted-foreground'>{courier}</span>
          <span className='font-semibold tabular-nums'>{count}</span>
        </span>
      ))}
      {statusCounts.length > 0 && (
        <span className='mx-0.5 h-5 w-px shrink-0 bg-border' />
      )}
      {statusCounts.map(({ status, count }) => (
        <span
          key={status}
          className={cn(
            'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] bg-muted/60 px-2.5 text-xs capitalize sm:text-sm',
          )}
        >
          <span className='text-muted-foreground'>{statusLabel(status)}</span>
          <span className='font-semibold tabular-nums'>{count}</span>
        </span>
      ))}
    </div>
  )
}
