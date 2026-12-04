import { AlertCircle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { classifyApiError } from '@/lib/api-error'

/**
 * WidgetShell-style error block for the security panels: classified message
 * + outline Retry. Rendered inside the panel's CardContent instead of a
 * silent blank (SummaryCards returned null on API failure before).
 */
export function WidgetError({
  error,
  onRetry,
  className = 'py-8',
}: {
  error: unknown
  onRetry?: () => void
  className?: string
}) {
  return (
    <div className={`flex flex-col items-center justify-center text-center ${className}`}>
      <AlertCircle className="h-8 w-8 text-destructive mb-2" />
      <p className="text-sm text-muted-foreground mb-3">{classifyApiError(error).message}</p>
      {onRetry && (
        <Button variant="outline" size="sm" className="tap-h" onClick={onRetry}>
          <RefreshCw className="h-3 w-3 mr-1" /> Retry
        </Button>
      )}
    </div>
  )
}

/** Stale-data banner: previous data stays visible under a warning + retry. */
export function StaleDataBanner({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs">
      <span>{classifyApiError(error).message} Showing last loaded data.</span>
      {onRetry && (
        <Button variant="outline" size="sm" className="tap-h shrink-0" onClick={onRetry}>
          <RefreshCw className="h-3 w-3 mr-1" /> Retry
        </Button>
      )}
    </div>
  )
}
