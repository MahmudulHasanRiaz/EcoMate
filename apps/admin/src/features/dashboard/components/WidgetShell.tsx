import type { ReactNode } from 'react'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { classifyApiError } from '@/lib/api-error'
import { TONE_SOFT_BADGE, type StatusTone } from '@/components/ui/dashboard'

interface WidgetShellProps {
  title: string
  description?: string
  isLoading: boolean
  error?: Error
  /** Previous data exists: keep showing it under a banner instead of blanking. */
  hasData?: boolean
  onRetry?: () => void
  children: ReactNode
  className?: string
  action?: ReactNode
  /** Colored header icon badge (chart-card identity). Purely presentational. */
  icon?: ReactNode
  /** Badge tone for the header icon (default info). */
  iconTone?: StatusTone
}

export function WidgetShell({ title, description, isLoading, error, hasData, onRetry, children, className = '', action, icon, iconTone = 'info' }: WidgetShellProps) {
  if (error && !hasData) {
    return (
      <Card className={cn('flex h-auto flex-col md:h-full', className)}>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="truncate text-sm font-medium leading-tight" title={title}>{title}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-1 flex-col items-center justify-center py-6 text-center md:py-8">
            <AlertCircle className="h-8 w-8 text-destructive mb-2" />
            <p className="text-sm text-muted-foreground mb-3">{classifyApiError(error).message}</p>
            {onRetry && (
              <Button variant="outline" size="sm" className="tap-h" onClick={onRetry}>
                <RefreshCw className="h-3 w-3 mr-1" /> Retry
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    )
  }

  if (isLoading) {
    return (
      <Card className={cn('flex h-auto flex-col md:h-full', className)}>
        <CardHeader className="pb-3">
          <Skeleton className="h-4 w-32" />
          {description && <Skeleton className="h-3 w-48 mt-1" />}
        </CardHeader>
        <CardContent>
          <Skeleton className="min-h-[96px] w-full flex-1 md:min-h-[140px] rounded-[4px]" />
        </CardContent>
      </Card>
    )
  }

  return (
    <Card className={cn('chart-card flex h-auto min-w-0 flex-col md:h-full', className)}>
      <CardHeader className="flex min-h-[44px] flex-row items-center justify-between gap-2 space-y-0 px-4 pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {icon ? <span className={cn('chart-card-header-icon shrink-0 border', TONE_SOFT_BADGE[iconTone])}>{icon}</span> : null}
          <div className="min-w-0">
            <CardTitle className="text-sm font-medium leading-tight">{title}</CardTitle>
            {description && <CardDescription className="mt-0.5 line-clamp-1 text-xs leading-snug">{description}</CardDescription>}
          </div>
        </div>
        {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col px-4 pb-4">
        {error && hasData ? (
          <div className="mb-3 flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs">
            <span>{classifyApiError(error).message} Showing last loaded data.</span>
            {onRetry && <Button variant="outline" size="sm" className="tap-h shrink-0" onClick={onRetry}><RefreshCw className="h-3 w-3 mr-1" /> Retry</Button>}
          </div>
        ) : null}
        {children}
      </CardContent>
    </Card>
  )
}
