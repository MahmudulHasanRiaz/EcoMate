import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * Inline error state for a failed query. List/KPI pages must show this
 * instead of rendering the failure as an empty list or ৳0.
 */
export function QueryError({
  message = 'Failed to load. Please try again.',
  onRetry,
}: {
  message?: string
  onRetry?: () => void
}) {
  return (
    <div
      role='alert'
      className='flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive'
    >
      <AlertTriangle className='h-4 w-4 shrink-0' />
      <span className='flex-1'>{message}</span>
      {onRetry && (
        <Button variant='outline' size='sm' onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  )
}
