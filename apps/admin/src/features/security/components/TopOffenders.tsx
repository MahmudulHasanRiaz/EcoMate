import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ShieldAlert } from 'lucide-react'
import type { TopOffender } from '../types'
import { WidgetError, StaleDataBanner } from './widget-error'

interface TopOffendersProps {
  data: TopOffender[] | undefined
  isLoading: boolean
  window: string
  error?: unknown
  onRetry?: () => void
}

/** A bare actorId is an opaque UUID — show it only on hover, never inline. */
function ActorIdCell({ actorId }: { actorId: string }) {
  if (!actorId) return <span className='text-xs'>—</span>
  return (
    <span className='text-xs' title={actorId}>
      —
    </span>
  )
}

export function TopOffenders({ data, isLoading, window, error, onRetry }: TopOffendersProps) {
  return (
    <Card className="chart-card rounded-lg">
      <CardHeader>
        <div className="flex items-center gap-2.5">
          <span className="chart-card-header-icon bg-danger-soft text-danger border border-danger/25">
            <ShieldAlert className="h-4 w-4" />
          </span>
          <CardTitle className="text-lg">Top Offenders ({window})</CardTitle>
        </div>
      </CardHeader>
      <CardContent>
        {error && !data ? (
          <WidgetError error={error} onRetry={onRetry} />
        ) : (
          <>
            {error && data && <StaleDataBanner error={error} onRetry={onRetry} />}
            {isLoading ? (
              <div className="space-y-2">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="h-8 skeleton-shimmer rounded bg-muted" />
                ))}
              </div>
            ) : !data || data.length === 0 ? (
              <p className="text-sm text-muted-foreground">No offenders in this window.</p>
            ) : (
              <Table className="dash-table">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12">#</TableHead>
                    <TableHead>Actor</TableHead>
                    <TableHead>ID</TableHead>
                    <TableHead className="text-right">Events</TableHead>
                    <TableHead className="text-right">Last Seen</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.map((o, i) => (
                    <TableRow key={`${o.actorType}-${o.actorId}`}>
                      <TableCell className="text-xs text-muted-foreground">{i + 1}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className="text-xs">{o.actorType}</Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        <ActorIdCell actorId={o.actorId} />
                      </TableCell>
                      <TableCell className="text-right font-semibold">{o.count}</TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {new Date(o.lastSeen).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}
