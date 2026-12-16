'use client'

import { useQuery } from '@tanstack/react-query'
import { UserPlus } from 'lucide-react'
import { WidgetShell } from '../components/WidgetShell'
import { dashboardApi } from '../api'
import { formatDate } from '../utils'
import type { WidgetProps } from '../types'

export function NewCustomers({ dateRange }: WidgetProps) {
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['dashboard-new-customers', dateRange.start.toISOString(), dateRange.end.toISOString()],
    queryFn: () => dashboardApi.getNewCustomers(dateRange.start.toISOString(), dateRange.end.toISOString()),
  })

  const customers = data?.data || []

  return (
    <WidgetShell title="New Customers" description="Latest sign-ups — acquisition analysis lives in Analytics → Customers" isLoading={isLoading} error={error ?? undefined} hasData={data != null} onRetry={() => refetch()} icon={<UserPlus className="h-4 w-4" />} iconTone="cyan">
      {customers.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center py-6 text-center">
          <UserPlus className="h-8 w-8 text-muted-foreground mb-2" />
          <p className="text-sm text-muted-foreground font-medium">No new customers</p>
        </div>
      ) : (
        <div className="max-h-[280px] flex-1 space-y-2 overflow-y-auto pr-1">
          {customers.map(c => (
            <div key={c.id} className="flex items-center justify-between gap-2 p-2 rounded-[4px] border border-border/55 bg-muted/20 transition-colors duration-200 hover:bg-accent-cyan-soft/40">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground truncate">{c.firstName} {c.lastName}</p>
                <p className="text-[10px] text-muted-foreground truncate">{c.email}</p>
              </div>
              <span className="shrink-0 text-[10px] text-muted-foreground font-medium">{formatDate(c.createdAt)}</span>
            </div>
          ))}
        </div>
      )}
    </WidgetShell>
  )
}
