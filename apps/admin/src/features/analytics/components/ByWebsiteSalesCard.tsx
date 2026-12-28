import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Globe } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { Card, CardContent } from '@/components/ui/card'
import {
  WebsiteFilterSelect, showWebsiteFilter, useWebsites, websiteFilterParam,
} from '@/features/channels/websites/website-filter'

interface ByWebsiteRow {
  websiteId: string | null
  websiteName: string | null
  orders: number
  revenue: number
}
interface ByWebsiteReport {
  enabled: boolean
  data: ByWebsiteRow[]
  totalOrders: number
  totalRevenue: number
}

/**
 * Phase 7 per-EcoMate-Website sales report. Hidden entirely
 * for single-website tenants and while the backend flag is
 * off (enabled:false). Selecting a website also shows that
 * website's sales KPI (same range) — total = sum of rows,
 * unattributed (POS/manual) row included.
 */
export function ByWebsiteSalesCard({
  preset,
  startDate,
  endDate,
}: {
  preset: string
  startDate?: string
  endDate?: string
}) {
  const { data: websites } = useWebsites()
  const [websiteId, setWebsiteId] = useState('')
  const show = showWebsiteFilter(websites)
  const rangeParams = {
    preset,
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
  }
  const report = useQuery({
    queryKey: ['analytics-by-website', rangeParams],
    queryFn: () =>
      apiClient
        .get<ByWebsiteReport>('/analytics/by-website', { params: rangeParams })
        .then((r) => r.data),
    enabled: show,
    staleTime: 30_000,
  })
  const selected = websiteFilterParam(websiteId)
  const kpi = useQuery({
    queryKey: ['analytics-sales-kpi-website', selected, startDate, endDate],
    queryFn: () =>
      apiClient
        .get('/analytics/sales-kpi', {
          params: {
            websiteId: selected,
            ...(startDate ? { startDate } : {}),
            ...(endDate ? { endDate } : {}),
          },
        })
        .then((r) => r.data as { totalOrders: number; totalRevenue: number }),
    enabled: show && !!selected,
    staleTime: 30_000,
  })
  if (!show || report.data?.enabled === false) return null
  const rows = report.data?.data ?? []
  return (
    <Card className='rounded-[4px] shadow-none'>
      <CardContent className='p-0'>
        <div className='flex flex-wrap items-center gap-2 border-b px-3 py-2'>
          <Globe className='h-4 w-4 text-primary-ink' />
          <h3 className='text-[13px] font-extrabold'>EcoMate Website</h3>
          <span className='ml-auto'>
            <WebsiteFilterSelect value={websiteId} onChange={setWebsiteId} />
          </span>
        </div>
        <div className='divide-y'>
          {rows.map((r) => (
            <div
              key={r.websiteId ?? 'unattributed'}
              className='flex items-center gap-3 px-3 py-2 text-sm'
            >
              <span className='min-w-0 flex-1 truncate font-semibold'>
                {r.websiteName ?? '—'}
              </span>
              <span className='tabular-nums text-muted-foreground'>
                {r.orders.toLocaleString('en-BD')}
              </span>
              <span className='w-28 text-right font-bold tabular-nums'>
                ৳{r.revenue.toLocaleString('en-BD')}
              </span>
            </div>
          ))}
          {report.data && (
            <div className='flex items-center gap-3 px-3 py-2 text-sm font-extrabold'>
              <span className='min-w-0 flex-1'>Total</span>
              <span className='tabular-nums'>
                {report.data.totalOrders.toLocaleString('en-BD')}
              </span>
              <span className='w-28 text-right tabular-nums'>
                ৳{report.data.totalRevenue.toLocaleString('en-BD')}
              </span>
            </div>
          )}
          {selected && kpi.data && (
            <div className='flex items-center gap-3 bg-primary/5 px-3 py-2 text-sm'>
              <span className='min-w-0 flex-1 truncate font-semibold'>
                {rows.find((r) => r.websiteId === selected)?.websiteName ?? 'EcoMate Website'}
              </span>
              <span className='tabular-nums text-muted-foreground'>
                {kpi.data.totalOrders.toLocaleString('en-BD')}
              </span>
              <span className='w-28 text-right font-bold tabular-nums'>
                ৳{kpi.data.totalRevenue.toLocaleString('en-BD')}
              </span>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
