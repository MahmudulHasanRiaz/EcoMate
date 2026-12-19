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
import { Activity } from 'lucide-react'
import type { SecurityEventItem } from '../types'
import { WidgetError, StaleDataBanner } from './widget-error'

interface EventTimelineProps {
  data: SecurityEventItem[] | undefined
  isLoading: boolean
  error?: unknown
  onRetry?: () => void
}

const severityBadge: Record<string, 'danger' | 'warning' | 'success' | 'info'> = {
  CRITICAL: 'danger',
  HIGH: 'warning',
  MEDIUM: 'warning',
  LOW: 'success',
  INFO: 'info',
}

/** Human labels for known security event types; unknowns are humanized. */
const EVENT_TYPE_LABELS: Record<string, string> = {
  failed_login: 'Failed login',
  login_success: 'Login success',
  rate_limit_exceeded: 'Rate limit exceeded',
  auto_block_created: 'Auto block created',
  auto_block_expired: 'Auto block expired',
  ip_blocked: 'IP blocked',
  phone_blocked: 'Phone blocked',
  waf_blocked: 'WAF blocked',
  bot_detected: 'Bot detected',
  suspicious_activity: 'Suspicious activity',
  account_locked: 'Account locked',
  csrf_failure: 'CSRF failure',
}

/** 'rate_limit_exceeded' → 'Rate limit exceeded'; camelCase also split. */
function humanizeEventCode(code: string): string {
  const words = code
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[_\s]+/)
    .filter(Boolean)
  if (words.length === 0) return code
  return words
    .map((w) => (w === w.toUpperCase() && w.length > 1 ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

export function eventTypeLabel(code: string): string {
  return EVENT_TYPE_LABELS[code] ?? humanizeEventCode(code)
}

export function EventTimeline({ data, isLoading, error, onRetry }: EventTimelineProps) {
  return (
    <Card className="chart-card rounded-lg">
      <CardHeader>
        <div className="flex items-center gap-2.5">
          <span className="chart-card-header-icon bg-info-soft text-info border border-info/25">
            <Activity className="h-4 w-4" />
          </span>
          <CardTitle className="text-lg">Recent Events</CardTitle>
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
                  <div key={i} className="h-10 skeleton-shimmer rounded bg-muted" />
                ))}
              </div>
            ) : !data || data.length === 0 ? (
              <p className="text-sm text-muted-foreground">No events recorded.</p>
            ) : (
              <Table className="dash-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Severity</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead>Actor</TableHead>
                    <TableHead>IP</TableHead>
                    <TableHead>Description</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell className="whitespace-nowrap text-xs">
                        {new Date(e.timestamp).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}
                      </TableCell>
                      <TableCell>
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs" title={e.eventType}>
                          {eventTypeLabel(e.eventType)}
                        </code>
                      </TableCell>
                      <TableCell>
                        <Badge variant={severityBadge[e.severity] ?? 'outline'} className="text-xs">
                          {e.severity}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs">{e.source}</TableCell>
                      <TableCell className="text-xs">{e.actorType}</TableCell>
                      <TableCell className="font-mono text-xs">{e.ipAddress ?? '—'}</TableCell>
                      <TableCell className="max-w-xs truncate text-xs">{e.description ?? '—'}</TableCell>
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
