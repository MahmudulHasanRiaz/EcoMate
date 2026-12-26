import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { BarChart3, Download, TrendingUp, TrendingDown, RefreshCw, Scale } from 'lucide-react'
import { marketingApi, money, fmtDate, apiErrorMessage } from './api'
import { DateRangeFilter, presetRange, type DateRange } from './product-assignment'
import { apiClient } from '@/lib/api-client'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table, TableHeader, TableRow, TableHead, TableBody, TableCell,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Link } from '@tanstack/react-router'
import { MarketingAccessGate, useMarketingAccess } from './access'
import { downloadCsv, toCsv } from '@/lib/csv'

export function MarketingReports() {
  return (
    <MarketingAccessGate title="Reports">
      <MarketingReportsPage />
    </MarketingAccessGate>
  )
}

function MarketingReportsPage() {
  const queryClient = useQueryClient()
  const [period, setPeriod] = useState('day')
  const [range, setRange] = useState<DateRange>(() => presetRange(30))
  const { canManage } = useMarketingAccess()

  const periodLabels: Record<string, string> = {
    day: 'Daily',
    week: 'Weekly',
    month: 'Monthly',
    quarter: 'Quarterly',
    year: 'Yearly',
  }

  const { data: overview, isLoading, isError: overviewError, refetch: refetchOverview } = useQuery({
    queryKey: ['marketing-analysis-overview', period, range],
    queryFn: () => apiClient.get('/marketing/analysis/overview', { params: { period, ...range } }).then(r => r.data as any),
  })
  const { data: kpis, isError: kpisError, refetch: refetchKpis } = useQuery({
    queryKey: ['marketing-analysis-kpis', range],
    queryFn: () => marketingApi.analysis.kpis(range).then(r => r.data as any),
  })
  const { data: perf, isError: perfError, refetch: refetchPerf } = useQuery({
    queryKey: ['marketing-analysis-campaign-performance', range],
    queryFn: () => marketingApi.campaigns.list({ page: 1, perPage: 50, ...range }).then(r => r.data),
  })
  const { data: profitability, isError: profitabilityError, refetch: refetchProfitability } = useQuery({
    queryKey: ['marketing-analysis-profitability', range],
    queryFn: () => marketingApi.analysis.profitability(range).then(r => r.data as any),
  })
  const { data: fundingPnl, isError: fundingError, refetch: refetchFunding } = useQuery({
    queryKey: ['marketing-funding-pnl', range],
    queryFn: () => marketingApi.analysis.fundingPnL(range).then(r => r.data as any),
  })

  const recalcMut = useMutation({
    mutationFn: () => marketingApi.analysis.recalculate(),
    onSuccess: () => {
      toast.success('Summaries recalculated')
      ;['marketing-analysis-overview', 'marketing-analysis-kpis', 'marketing-analysis-profitability'].forEach((k) =>
        queryClient.invalidateQueries({ queryKey: [k] }))
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Recalculate failed')),
  })

  const series = useMemo(() => ((overview?.series ?? []) as any[]).slice(-30), [overview])
  const maxSpend = Math.max(1, ...series.map((d) => Number(d.spend)))
  const tick = (s: string) => (s.length > 5 ? s.slice(5) : s)

  const stat = (label: string, value: string, sub?: string) => (
    <Card><CardContent className="p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
    </CardContent></Card>
  )

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <BarChart3 className="h-5 w-5" />
          <h1 className="text-lg font-semibold">Reports</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={!canManage || recalcMut.isPending} onClick={() => recalcMut.mutate()}>
            <RefreshCw className={`mr-1 h-4 w-4 ${recalcMut.isPending ? 'animate-spin' : ''}`} />
            Recalculate summaries
          </Button>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <DateRangeFilter value={range} onChange={setRange} />
          <Button variant="outline" size="sm" disabled={(perf?.data ?? []).length === 0}
            onClick={() => downloadCsv('marketing-report.csv', toCsv(
              ['Campaign', 'Ad account', 'Status', 'Spend', 'Product', 'Budget/day', 'Attributed orders'],
              (perf?.data ?? []).map((c) => [c.name, c.adAccount?.name ?? '', c.effectiveStatus ?? c.status,
                c.spend ?? '', c.assignedProduct?.name ?? c.suggestedProduct?.name ?? '',
                c.dailyBudget ?? '', c._count?.orderAttributions ?? 0]),
            ))}>
            <Download className="me-1 h-3.5 w-3.5" aria-hidden /> Export
          </Button>
        </div>
        {(overviewError || kpisError || perfError || profitabilityError || fundingError) && (
          <div className="mb-3 flex items-center justify-between gap-3 rounded-[4px] border border-destructive/40 bg-destructive/5 px-3 py-2">
            <p className="text-sm text-destructive">Some report data could not be loaded — affected figures show “—”, not zero.</p>
            <Button variant="outline" size="sm" onClick={() => { refetchOverview(); refetchKpis(); refetchPerf(); refetchProfitability(); refetchFunding() }}>Retry</Button>
          </div>
        )}
        {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {!isLoading && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {stat('Campaign spend', kpis ? money(Number(kpis.platform?.spend ?? 0)) : '—', kpis ? `${Number(kpis.platform?.impressions ?? 0).toLocaleString('en-BD')} impressions` : undefined)}
            {stat('Platform revenue', kpis ? money(Number(kpis.platform?.purchaseValue ?? 0)) : '—', kpis ? `${Number(kpis.platform?.purchases ?? 0)} purchases` : undefined)}
            {stat('Order revenue', kpis ? money(Number(kpis.store?.revenue ?? 0)) : '—', kpis ? `${kpis.store?.orders ?? 0} attributed orders` : undefined)}
            {stat('Net profit', kpis ? money(Number(kpis.store?.grossProfit ?? 0)) : '—', kpis ? `ROAS ${Number(kpis.store?.roas ?? 0).toFixed(2)}` : undefined)}
          </div>
        )}

        <Card className="mt-4">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-semibold">{periodLabels[period] ?? 'Daily'} spend vs order revenue</CardTitle>
            <select
              aria-label="Group by"
              className="h-8 rounded-[4px] border bg-background px-2 text-xs"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
            >
              <option value="day">Day</option>
              <option value="week">Week</option>
              <option value="month">Month</option>
              <option value="quarter">Quarter</option>
              <option value="year">Year</option>
            </select>
          </CardHeader>
          <CardContent>
            {series.length === 0 && <p className="py-4 text-center text-sm text-muted-foreground">{overview ? 'No daily data yet — sync an ad account to populate.' : 'Daily data unavailable.'}</p>}
            <div className="flex h-44 items-end gap-1">
              {series.map((d) => (
                <div key={String(d.date)} className="flex flex-1 flex-col items-center gap-1">
                  <div className="flex w-full flex-1 items-end gap-0.5">
                    <div className="w-1/2 rounded-t bg-primary/70" style={{ height: `${(Number(d.spend) / maxSpend) * 100}%`, minHeight: 2 }}
                      title={`spend ${money(Number(d.spend))}`} />
                    <div className="w-1/2 rounded-t bg-success/80" style={{ height: `${Math.min(100, (Number(d.revenue) / Math.max(1, maxSpend)) * 100)}%`, minHeight: 2 }}
                      title={`revenue ${money(Number(d.revenue))}`} />
                  </div>
                  <span className="text-[9px] text-muted-foreground">{tick(String(d.label ?? d.date))}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        <div className="mt-4">
          <Tabs defaultValue="campaigns">
            <TabsList>
              <TabsTrigger value="campaigns">Campaigns</TabsTrigger>
              <TabsTrigger value="profitability">Profitability</TabsTrigger>
              <TabsTrigger value="funding">Funding P&amp;L</TabsTrigger>
            </TabsList>

            <TabsContent value="campaigns">
              <Card>
                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Campaign</TableHead>
                        <TableHead>Ad account</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead className="text-right">Spend</TableHead>
                        <TableHead className="hidden md:table-cell">Product</TableHead>
                        <TableHead className="text-right">Budget/day</TableHead>
                        <TableHead className="text-right">Attributed orders</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(perf?.data ?? []).length === 0 && (
                        <TableRow><TableCell colSpan={7} className="py-6 text-center text-sm text-muted-foreground">
                          {perf ? 'No campaigns yet. Connect an ad account and run a sync.' : 'Campaign data unavailable.'}
                        </TableCell></TableRow>
                      )}
                      {(perf?.data ?? []).map((c) => (
                        <TableRow key={c.id}>
                          <TableCell className="text-sm font-medium">
                            <Link to="/op/marketing/campaigns/$id" params={{ id: c.id }} className="hover:underline">
                              {c.name}
                            </Link>
                          </TableCell>
                          <TableCell className="text-sm">{c.adAccount?.name ?? '—'}</TableCell>
                          <TableCell><span className="text-xs">{c.effectiveStatus ?? c.status}</span></TableCell>
                          <TableCell className="text-right tabular-nums">
                            {c.spend != null ? money(Number(c.spend)) : '—'}
                          </TableCell>
                          <TableCell className="hidden text-sm md:table-cell">
                            {c.assignedProduct?.name ?? c.suggestedProduct?.name ?? '—'}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{c.dailyBudget ? `$${Number(c.dailyBudget).toFixed(2)}` : '—'}</TableCell>
                          <TableCell className="text-right tabular-nums">{c._count?.orderAttributions ?? 0}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="profitability">
              <Card>
                <CardContent className="p-0">
                  <div className="flex items-center justify-between border-b px-4 py-2">
                    <p className="text-xs text-muted-foreground">Order-total share of campaign day spend (product_value).</p>
                    <Button variant="outline" size="sm" disabled={!canManage} onClick={() => marketingApi.analysis.rebuildAllocations(range).then(() => {
                      toast.success('Allocations rebuilt')
                      queryClient.invalidateQueries({ queryKey: ['marketing-analysis-profitability'] })
                    }).catch((e: any) => toast.error(apiErrorMessage(e, 'Rebuild failed')))}>
                      <Scale className="mr-1 h-3 w-3" />Rebuild allocations
                    </Button>
                  </div>
                  <div className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">
                    {stat('Store revenue', profitability ? money(Number(profitability.storeRevenue ?? 0)) : '—')}
                    {stat('Marketing cost', profitability ? money(Number(profitability.marketingCost ?? 0)) : '—')}
                    {stat('Gross profit', profitability ? money(Number(profitability.grossProfit ?? 0)) : '—',
                      profitability ? `${Number(profitability.grossMargin ?? 0).toFixed(1)}% margin` : undefined)}
                    {stat('Attributed orders', profitability ? String(profitability.attributedOrders ?? 0) : '—',
                      profitability ? `${money(Number(profitability.platformSpend ?? 0))} platform spend` : undefined)}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="funding">
              <Card>
                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Entry</TableHead>
                        <TableHead>Date</TableHead>
                        <TableHead>Description</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {((fundingPnl?.entries ?? []) as any[]).length === 0 && (
                        <TableRow><TableCell colSpan={4} className="py-6 text-center text-sm text-muted-foreground">
                          {fundingPnl ? 'No funding journal entries yet — post confirmed funding to accounting.' : 'Funding data unavailable.'}
                        </TableCell></TableRow>
                      )}
                      {((fundingPnl?.entries ?? []) as any[]).map((e) => (
                        <TableRow key={e.id}>
                          <TableCell className="text-sm font-medium">{e.entryNo}</TableCell>
                          <TableCell className="text-sm tabular-nums">{fmtDate(e.entryDate)}</TableCell>
                          <TableCell className="text-sm">{e.description}</TableCell>
                          <TableCell className="text-right tabular-nums">{money(Number(e.totalDebit))}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  <div className="flex justify-end border-t px-4 py-2">
                    <p className="text-sm font-semibold tabular-nums">Total {fundingPnl ? money(Number(fundingPnl.total ?? 0)) : '—'}</p>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </div>

        <div className="mt-4 flex items-center gap-3 text-xs text-muted-foreground">
          <TrendingUp className="h-3.5 w-3.5 text-success" /> Positive net
          <TrendingDown className="h-3.5 w-3.5 text-danger" /> Negative net
          <span className="ml-auto">Period {fmtDate(overview?.series?.[0]?.date)} — {fmtDate(overview?.series?.[overview?.series?.length - 1]?.date)}</span>
        </div>
      </Main>
    </>
  )
}