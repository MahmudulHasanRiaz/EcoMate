'use client'

import { useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { TriangleAlert, Users } from 'lucide-react'
import { appHref } from '@/lib/app-href'
import { WidgetShell } from '../dashboard/components/WidgetShell'
import { StatusBadge, riseStyle, type StatusTone } from '@/components/ui/dashboard'
import { useCustomerCohorts, useCustomersList, useCustomersSummary } from './hooks'
import {
  CLR_STATEMENT,
  UNATTRIBUTED_STATEMENT,
  formatBDT,
  formatPct,
  type AnalyticsFilters,
  type CustomerCohort,
  type CustomerSegmentLabel,
  type CustomerUnattributed,
  type KpiValue,
} from './types'
import { useAnalyticsFilters } from './use-filters'
import { AnalyticsFilterBar } from './components/AnalyticsFilterBar'
import { AnalyticsExportButton } from './components/AnalyticsExportButton'
import { AnalyticsPageHeader, AnalyticsSection, InfoDisclosure, MetricMetaFooter } from './components/analytics-ui'
import { KpiCard } from './components/KpiCard'
import { plainLine } from './components/info-copy'
import { DrilldownPanel, type DrilldownItem } from './components/DrilldownPanel'

const COUNT_FORMAT = (v: number) => v.toLocaleString('en-BD')

const CUSTOMER_DRILLDOWN: DrilldownItem[] = [
  { label: 'New segment → customers → order history', description: 'First-time buyers in this period, down to their orders', to: '/mon/analytics/customers', params: { segment: 'new' } },
  { label: 'Returning segment → customers → order history', description: 'Buyers from before this period, down to their orders', to: '/mon/analytics/customers', params: { segment: 'returning' } },
  { label: 'VIP segment → customers → order history', description: 'Returning buyers with 5 or more lifetime Delivered orders', to: '/mon/analytics/customers', params: { segment: 'vip' } },
  { label: 'Customer → order history', description: 'Saved customers open their record. Guests open orders by phone', to: '/op/customers' },
  { label: 'Unattributed → phone-less guest orders', description: 'Orders with no phone. Add a phone number to link them', to: '/op/orders' },
]

/**
 * Customer Lifetime Revenue, flattened (W2): a section, never a Card
 * nesting a KpiCard. The observed-CLR statement lives in disclosure —
 * the section subtext keeps the never-a-prediction promise visible.
 */
export function ClrSection({
  clr,
  formulaVersion,
}: {
  clr: { total: KpiValue; statement: string }
  formulaVersion: string
}) {
  return (
    <AnalyticsSection title="Customer Lifetime Revenue (observed)" subtext="Total sales so far. Not a forecast.">
      <div className="space-y-2" data-testid="clr-section">
        <KpiCard title="Cumulative CLR" kpi={clr.total} formulaVersion={formulaVersion} animate={false} />
        <InfoDisclosure
          label="About CLR"
          lines={[clr.statement ? plainLine(clr.statement) : CLR_STATEMENT]}
          contentTestId="clr-statement"
        />
      </div>
    </AnalyticsSection>
  )
}

/**
 * Pager in the SettlementTable idiom — real Buttons, never text-buttons.
 */
export function CustomerPager({
  page,
  totalPages,
  total,
  onPage,
}: {
  page: number
  totalPages: number
  total: number
  onPage: (page: number) => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 mt-3 text-xs text-muted-foreground" data-testid="customer-pager">
      <span>Page {page} of {totalPages} · {total} customer(s)</span>
      <span className="flex gap-2">
        <Button variant="outline" size="sm" className="tap-h cursor-pointer" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Prev
        </Button>
        <Button variant="outline" size="sm" className="tap-h cursor-pointer" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </span>
    </div>
  )
}

/** W9/limitation-12 disclosure: phone-less guests are counted singly, never merged. */
export function UnattributedBanner({ unattributed }: { unattributed: CustomerUnattributed }) {
  if (unattributed.orders === 0) return null
  return (
    <Card className="chart-card rounded-lg border-warning/30 bg-warning-soft" data-testid="unattributed-banner">
      <CardContent className="pt-4 flex items-start gap-3">
        <TriangleAlert className="h-4 w-4 text-warning shrink-0 mt-0.5" />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="text-sm font-medium">
            {unattributed.orders} unattributed order(s) · {unattributed.customers} unattributed customer(s) ·{' '}
            {formatBDT(unattributed.revenue)} unattributed revenue
          </p>
          <InfoDisclosure
            label="About unattributed orders"
            lines={[unattributed.statement ? plainLine(unattributed.statement) : UNATTRIBUTED_STATEMENT]}
            contentTestId="unattributed-statement"
          />
        </div>
      </CardContent>
    </Card>
  )
}

/** Cohort heatmap-lite: acquisition month rows × window-month retention cells. */
export function CohortTable({ cohorts, months }: { cohorts: CustomerCohort[]; months: string[] }) {
  return (
    <div className="overflow-x-auto" data-testid="cohort-table">
      <table className="dash-table w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            <th className="py-2 pr-3 font-medium sticky left-0 bg-card z-10">First buy</th>
            <th className="py-2 pr-3 font-medium text-right">Buyers</th>
            {months.map((m) => (
              <th key={m} className="py-2 pr-3 font-medium text-right">{m}</th>
            ))}
            <th className="py-2 pr-3 font-medium text-right">Total sales</th>
          </tr>
        </thead>
        <tbody>
          {cohorts.map((c) => (
            <tr key={c.acquisitionMonth} className="border-t border-border/50 transition-colors hover:bg-muted/40" data-testid={`cohort-row-${c.acquisitionMonth}`}>
              <td className="py-2 pr-3 font-medium sticky left-0 bg-card z-10">{c.acquisitionMonth}</td>
              <td className="py-2 pr-3 tabular-nums text-right">{c.size}</td>
              {months.map((m) => {
                const cell = c.retention.find((r) => r.month === m)
                if (!cell) return <td key={m} className="py-2 pr-3 text-right text-muted-foreground/40">—</td>
                const intensity = cell.rate === null ? 0 : cell.rate
                return (
                  <td key={m} className="py-2 pr-3 text-right">
                    <span
                      className="inline-block rounded px-2 py-0.5 tabular-nums bg-success-soft text-success border border-success/25"
                      style={{ opacity: (0.55 + intensity * 0.45).toFixed(2) }}
                      title={`${cell.active}/${c.size} active in ${m}`}
                    >
                      {formatPct(cell.rate)}
                    </span>
                  </td>
                )
              })}
              <td className="py-2 pr-3 tabular-nums font-medium text-right">{formatBDT(c.cumulativeClr)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const SEGMENT_TONE: Record<string, StatusTone> = {
  new: 'info',
  returning: 'cyan',
  vip: 'pink',
}

function customerHistoryHref(row: { kind: 'profile' | 'guest'; profileId: string | null; phone: string | null }): string {
  if (row.kind === 'profile' && row.profileId) return `/op/customers/${row.profileId}`
  if (row.phone) return `/op/orders?search=${encodeURIComponent(row.phone)}`
  return '/op/orders'
}

/**
 * Customer Analytics (P6, §2.7): acquisition (new vs returning), repeat
 * rate, per-customer value, observed CLR (never a prediction), cohort
 * retention × cumulative CLR (stated insufficient_history under two months),
 * unattributed disclosure, and the §4.2 drill (segment → customer → order
 * history). Recognised orders only — Delivered is the recognition event.
 */
export default function CustomerAnalytics() {
  const [filters, setFilters] = useAnalyticsFilters()
  const [page, setPage] = useState(1)
  const [segment, setSegment] = useState<string>('')
  const pageSize = 20
  const { data, isLoading, error, refetch } = useCustomersSummary(filters)
  const cohorts = useCustomerCohorts(filters)
  const list = useCustomersList(filters, page, pageSize, segment || undefined)

  const onFilters = (n: AnalyticsFilters) => {
    setFilters(n)
    setPage(1)
  }
  const onSegment = (s: string) => {
    setSegment(s === 'all' ? '' : s)
    setPage(1)
  }

  return (
    <div className="p-4 sm:p-6 space-y-4 sm:space-y-6">
      <AnalyticsPageHeader
        icon={Users}
        title="Customer Analytics"
        subtitle="Delivered buyers only. Total sales so far, not a forecast."
        tileClassName="bg-accent-cyan-soft text-accent-cyan border-accent-cyan/25"
      />

      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
        <AnalyticsFilterBar value={filters} onChange={onFilters} />
        </div>
        <AnalyticsExportButton page="customers" filters={filters} sections={{ Summary: data, Cohorts: cohorts.data, Customers: list.data }} />
      </div>

      <WidgetShell
        title="Customers"
        isLoading={isLoading}
        error={error as Error | undefined}
        onRetry={() => refetch()}
      >
        {data ? (
          <div className="space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 animate-rise" style={riseStyle(0)} data-testid="acquisition-band">
              <KpiCard title="New Customers" kpi={data.data.acquisition.newCustomers} format={COUNT_FORMAT} formulaVersion={data.meta.formulaVersion} drilldownHref="/mon/analytics/customers?segment=new" animate={false} />
              <KpiCard title="Returning Customers" kpi={data.data.acquisition.returningCustomers} format={COUNT_FORMAT} formulaVersion={data.meta.formulaVersion} drilldownHref="/mon/analytics/customers?segment=returning" animate={false} />
              <KpiCard title="Total Customers" kpi={data.data.acquisition.totalCustomers} format={COUNT_FORMAT} formulaVersion={data.meta.formulaVersion} animate={false} />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 animate-rise" style={riseStyle(1)}>
              <KpiCard title="Repeat Purchase Rate" kpi={data.data.repeat.rate} format={(v) => formatPct(v)} formulaVersion={data.meta.formulaVersion} animate={false} />
              <KpiCard title="Revenue per Customer" kpi={data.data.value.revenuePerCustomer} formulaVersion={data.meta.formulaVersion} animate={false} />
              <KpiCard title="Orders per Customer" kpi={data.data.value.ordersPerCustomer} format={COUNT_FORMAT} formulaVersion={data.meta.formulaVersion} animate={false} />
              <KpiCard title="Avg Customer Order Value" kpi={data.data.value.averageCustomerOrderValue} formulaVersion={data.meta.formulaVersion} animate={false} />
            </div>

            <ClrSection clr={data.data.clr} formulaVersion={data.meta.formulaVersion} />

            <UnattributedBanner unattributed={data.data.unattributed} />

            <Card className="chart-card rounded-lg">
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2.5">
                  <span className="chart-card-header-icon bg-accent-cyan-soft text-accent-cyan border border-accent-cyan/25">
                    <Users className="h-4 w-4" />
                  </span>
                  <CardTitle className="text-sm font-medium">Repeat buyers — by first-buy month × return rate × total sales</CardTitle>
                </div>
              </CardHeader>
              <CardContent>
                {cohorts.data ? (
                  cohorts.data.data.state === 'insufficient_history' ? (
                    <div data-testid="cohort-insufficient">
                      <p className="text-sm font-medium">Not enough history yet</p>
                      <p className="text-xs text-muted-foreground mt-1">{cohorts.data.data.insufficientReason ? plainLine(cohorts.data.data.insufficientReason) : null}</p>
                    </div>
                  ) : cohorts.data.data.cohorts.length === 0 ? (
                    <div className="flex items-center justify-center py-3 text-muted-foreground text-xs">No data</div>
                  ) : (
                    <CohortTable cohorts={cohorts.data.data.cohorts} months={cohorts.data.data.months} />
                  )
                ) : cohorts.isLoading ? (
                  <Skeleton className="h-[200px] w-full rounded-lg" />
                ) : (
                  <div className="flex items-center justify-center py-3 text-muted-foreground text-xs">No data</div>
                )}
              </CardContent>
            </Card>

            <Card className="chart-card rounded-lg">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="chart-card-header-icon bg-accent-cyan-soft text-accent-cyan border border-accent-cyan/25">
                      <Users className="h-4 w-4" />
                    </span>
                    <CardTitle className="text-sm font-medium">Customers — segment → customer → order history</CardTitle>
                  </div>
                  <Tabs value={segment || 'all'} onValueChange={onSegment}>
                    <TabsList className="tap-h max-w-full overflow-x-auto no-scrollbar">
                      <TabsTrigger value="all" className="tap-h">All</TabsTrigger>
                      <TabsTrigger value="new" className="tap-h">New</TabsTrigger>
                      <TabsTrigger value="returning" className="tap-h">Returning</TabsTrigger>
                      <TabsTrigger value="vip" className="tap-h">VIP</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
              </CardHeader>
              <CardContent>
                {list.data ? (
                  list.data.data.rows.length === 0 ? (
                    <div className="flex items-center justify-center py-3 text-muted-foreground text-xs">No data</div>
                  ) : (
                    <>
                      <div className="overflow-x-auto">
                        <table className="dash-table w-full text-sm">
                          <thead>
                            <tr className="text-left text-xs text-muted-foreground">
                              <th className="py-2 pr-3 font-medium sticky left-0 bg-card z-10">Customer</th>
                              <th className="py-2 pr-3 font-medium">Segment</th>
                              <th className="py-2 pr-3 font-medium text-right">Lifetime Orders</th>
                              <th className="py-2 pr-3 font-medium text-right">Lifetime Revenue</th>
                              <th className="py-2 pr-3 font-medium text-right">In This Period</th>
                              <th className="py-2 pr-3 font-medium">History</th>
                            </tr>
                          </thead>
                          <tbody>
                            {list.data.data.rows.map((r) => (
                              <tr key={r.key} className="border-t border-border/50 transition-colors hover:bg-muted/40" data-testid={`customer-row-${r.key}`}>
                                <td className="py-2 pr-3 sticky left-0 bg-card z-10">
                                  <span className="block font-medium">{r.name ?? r.phone ?? 'Guest'}</span>
                                  <span className="block text-xs text-muted-foreground">
                                    {r.kind === 'profile' ? 'Profile' : 'Guest'} {r.phone ? `· ${r.phone}` : ''}
                                  </span>
                                </td>
                                <td className="py-2 pr-3">
                                  <StatusBadge tone={SEGMENT_TONE[r.segment] ?? 'neutral'} data-testid={`segment-${r.segment as CustomerSegmentLabel}`}>
                                    {r.segment}
                                  </StatusBadge>
                                </td>
                                <td className="py-2 pr-3 tabular-nums text-right">{r.lifetimeOrders}</td>
                                <td className="py-2 pr-3 tabular-nums font-medium text-right">{formatBDT(r.lifetimeRevenue)}</td>
                                <td className="py-2 pr-3 tabular-nums text-right">{r.rangeOrders} order(s) · {formatBDT(r.rangeRevenue)}</td>
                                <td className="py-2 pr-3">
                                  <a href={appHref(customerHistoryHref(r))} className="text-xs underline underline-offset-2">
                                    Order history
                                  </a>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <CustomerPager page={list.data.data.page} totalPages={list.data.data.totalPages} total={list.data.data.total} onPage={(p) => setPage(p)} />
                    </>
                  )
                ) : list.isLoading ? (
                  <Skeleton className="h-[300px] w-full rounded-lg" />
                ) : (
                  <div className="flex items-center justify-center py-3 text-muted-foreground text-xs">No data</div>
                )}
              </CardContent>
            </Card>

            <DrilldownPanel filters={filters} items={CUSTOMER_DRILLDOWN} />

            <MetricMetaFooter
              formulaVersion={data.meta.formulaVersion}
              dataAsOf={data.meta.dataAsOf}
              dateBasis={data.meta.dateBasis}
              ladderState={data.meta.ladderState}
              periodDays={data.meta.range.periodDays}
            />
          </div>
        ) : isLoading ? (
          <Skeleton className="h-[400px] w-full rounded-lg" />
        ) : (
          <div className="flex items-center justify-center py-3 text-muted-foreground text-xs">No data</div>
        )}
      </WidgetShell>
    </div>
  )
}
