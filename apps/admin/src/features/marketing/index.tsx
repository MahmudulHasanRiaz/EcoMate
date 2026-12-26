import { useState } from 'react'
import { useQuery, useQueries } from '@tanstack/react-query'
import { Megaphone, TrendingUp, TrendingDown, Wallet, ShoppingCart, BadgeDollarSign, PiggyBank, RefreshCw, AlertCircle } from 'lucide-react'
import { marketingApi, money, fmtDate } from './api'
import { apiClient } from '@/lib/api-client'
import { classifyApiError } from '@/lib/api-error'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table, TableHeader, TableRow, TableHead, TableBody, TableCell,
} from '@/components/ui/table'
import { Link } from '@tanstack/react-router'

function deltaBadge(d: number | null) {
  if (d === null) return <span className="text-muted-foreground text-xs">—</span>
  const up = d >= 0
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${up ? 'text-success' : 'text-danger'}`}>
      {up ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
      {Math.abs(d).toFixed(1)}%
    </span>
  )
}

function verdictBadge(verdict: string | undefined) {
  if (!verdict || verdict === 'insufficient_data') {
    return <Badge variant="outline" className="text-muted-foreground">Insufficient data</Badge>
  }
  if (verdict === 'profitable') {
    return <Badge variant="success">Profitable</Badge>
  }
  if (verdict === 'near_break_even') {
    return <Badge variant="warning">Near break-even</Badge>
  }
  return <Badge variant="danger">Loss-making</Badge>
}

const CAMPAIGN_STATUS_LABELS: Record<string, string> = {
  ACTIVE: 'Active',
  PAUSED: 'Paused',
  ARCHIVED: 'Archived',
  DELETED: 'Deleted',
  SCHEDULED: 'Scheduled',
}

const SYNC_STATUS_LABELS: Record<string, string> = {
  running: 'Running',
  error: 'Last sync failed',
  success: 'Synced',
  idle: 'Idle',
}

/** 'ACTIVE' → 'Active'; 'IN_REVIEW' → 'In review'. Unknown enums stay readable. */
export function humanizeEnumCode(code: string | null | undefined, fallback = '—'): string {
  if (!code) return fallback
  const words = code
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[_\s]+/)
    .filter(Boolean)
  if (words.length === 0) return code
  return words
    .map((w) => (w === w.toUpperCase() && w.length > 1 ? w.charAt(0) + w.slice(1).toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

export function campaignStatusLabel(status?: string | null): string {
  if (!status) return '—'
  return CAMPAIGN_STATUS_LABELS[status] ?? humanizeEnumCode(status)
}

export function syncStatusLabel(status?: string | null): string {
  if (!status) return 'Never synced'
  return SYNC_STATUS_LABELS[status] ?? humanizeEnumCode(status)
}

function StatCard({ title, value, sub, icon: Icon, delta }: {
  title: string
  value: string
  sub?: string
  icon: any
  delta?: number | null
}) {
  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-sm font-medium text-muted-foreground">{title}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
            {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
          </div>
          <Icon className="h-5 w-5 text-muted-foreground" />
        </div>
        {delta !== undefined && <div className="mt-2">{deltaBadge(delta)}</div>}
      </CardContent>
    </Card>
  )
}

function StatCardSkeleton() {
  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex items-start justify-between">
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-8 w-32" />
            <Skeleton className="h-3 w-40" />
          </div>
          <Skeleton className="h-5 w-5 rounded" />
        </div>
      </CardContent>
    </Card>
  )
}

function StatCardError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-start gap-2 p-5">
        <div className="flex items-center gap-2 text-destructive">
          <AlertCircle className="h-5 w-5" />
          <span className="text-sm font-medium">Could not load KPIs</span>
        </div>
        <p className="text-sm text-muted-foreground">{classifyApiError(error).message}</p>
        {onRetry && (
          <Button variant="outline" size="sm" className="tap-h" onClick={onRetry}>
            <RefreshCw className="h-3 w-3 mr-1" /> Retry
          </Button>
        )}
      </CardContent>
    </Card>
  )
}

export function MarketingDashboard() {
  const [days, setDays] = useState(1)

  const toDate = new Date().toISOString().slice(0, 10)
  const from = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10)

  const { data: kpis, isLoading: kpisLoading, isError: kpisIsError, error: kpisError, refetch: kpisRefetch } = useQuery({
    queryKey: ['marketing-kpis', from, toDate],
    queryFn: () => marketingApi.analysis.kpis({ fromDate: from, toDate }).then(r => r.data),
  })
  const { data: overview } = useQuery({
    queryKey: ['marketing-overview', from, toDate],
    queryFn: () => marketingApi.analysis.overview({ fromDate: from, toDate }).then(r => r.data),
  })
  const { data: campaigns, isLoading: campaignsLoading } = useQuery({
    queryKey: ['marketing-campaigns-dash'],
    queryFn: () => marketingApi.campaigns.list({ page: 1, perPage: 8 }).then(r => r.data),
  })
  const { data: fundingSummary } = useQuery({
    queryKey: ['marketing-funding-summary'],
    queryFn: () => marketingApi.funding.summary().then(r => r.data),
  })

  // Fetch performance for each displayed campaign (max 8)
  const campaignIds = (campaigns?.data ?? []).map(c => c.id)
  const campaignPerfQueries = useQueries({
    queries: campaignIds.map(id => ({
      queryKey: ['marketing-campaign-perf', id, from, toDate],
      queryFn: () => marketingApi.campaigns.performance(id, { fromDate: from, toDate }).then(r => r.data as any),
      enabled: campaignIds.length > 0,
    })),
  })
  const campaignPerfMap = new Map(campaignIds.map((id, i) => [id, campaignPerfQueries[i]?.data]))

  // Financial position: total prepaid balance across accounts
  const totalPrepaid = (fundingSummary ?? []).reduce((s, f) => s + (f.remainingAmount ?? 0), 0)
  const totalReceived = (fundingSummary ?? []).reduce((s, f) => s + (f.receivedAmount ?? 0), 0)
  const totalConsumed = (fundingSummary ?? []).reduce((s, f) => s + (f.consumedAmount ?? 0), 0)
  const { data: accounts } = useQuery({
    queryKey: ['marketing-ad-accounts-dash'],
    queryFn: () => marketingApi.adAccounts.list({ page: 1, perPage: 50 }).then(r => r.data),
  })
  const { data: intelligence } = useQuery({
    queryKey: ['marketing-intelligence', from, toDate],
    queryFn: () => apiClient.get('/marketing/analysis/intelligence', { params: { fromDate: from, toDate } }).then(r => r.data as any),
  })

  const rows = overview?.series?.slice(-30) ?? []
  const roiSeries = ((intelligence?.roiTimeline ?? []) as any[])
  const maxAbsRoi = Math.max(1, ...roiSeries.map((d) => Math.abs(d.roi ?? 0)))

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Megaphone className="h-5 w-5" />
          <h1 className="text-lg font-semibold">Marketing Dashboard</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <select
            className="h-9 rounded-[4px] border bg-background px-3 text-sm"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={1}>Today</option>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        {kpisIsError && !kpis ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <StatCardError key={i} error={kpisError} onRetry={() => kpisRefetch()} />
            ))}
          </div>
        ) : kpisLoading && !kpis ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <StatCardSkeleton key={i} />
            ))}
          </div>
        ) : (
          <>
            {kpisIsError && (
              <div className="mb-3 flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs">
                <span>{classifyApiError(kpisError).message} Showing last loaded data.</span>
                <Button variant="outline" size="sm" className="tap-h shrink-0" onClick={() => kpisRefetch()}>
                  <RefreshCw className="h-3 w-3 mr-1" /> Retry
                </Button>
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard
                title="Platform Spend"
                value={money(kpis?.platform.spend, kpis?.platform.purchaseValue ? 'USD' : 'BDT')}
                sub={`${kpis?.platform.impressions ?? 0} impressions · ${kpis?.platform.clicks ?? 0} clicks`}
                icon={Wallet}
                delta={overview?.deltas.spend}
              />
              <StatCard
                title="Platform ROAS"
                value={kpis?.platform.roas ? `${kpis.platform.roas.toFixed(2)}x` : '—'}
                sub={`${kpis?.platform.purchases ?? 0} purchases`}
                icon={TrendingUp}
              />
              <StatCard
                title="Attributed Revenue"
                value={money(kpis?.store.revenue)}
                sub={`${kpis?.store.orders ?? 0} orders attributed`}
                icon={ShoppingCart}
                delta={overview?.deltas.revenue}
              />
              <StatCard
                title="Gross Profit"
                value={money(kpis?.store.grossProfit)}
                sub={`Marketing cost ${money(kpis?.store.marketingCost)} · Store ROAS ${kpis?.store.roas ? `${kpis.store.roas.toFixed(2)}x` : '—'}`}
                icon={PiggyBank}
                delta={overview?.deltas.profit}
              />
            </div>
          </>
        )}

        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">Marketing Intelligence</CardTitle>
            <CardDescription>{days === 1 ? 'Today' : `Last ${days} days`} · CAC, CPP, attribution confidence, ROI</CardDescription>
          </CardHeader>
          <CardContent>
            {!intelligence && <p className="text-sm text-muted-foreground">Loading…</p>}
            {intelligence && (
              <div className="grid gap-4 lg:grid-cols-3">
                <div className="space-y-3">
                  <div className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                    <span className="text-sm text-muted-foreground">CAC</span>
                    <span className="text-sm font-semibold tabular-nums">{intelligence.cac === null ? '—' : money(intelligence.cac)}</span>
                  </div>
                  <div className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                    <span className="text-sm text-muted-foreground">CPP</span>
                    <span className="text-sm font-semibold tabular-nums">{intelligence.cpp === null ? '—' : money(intelligence.cpp)}</span>
                  </div>
                  <div className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                    <span className="text-sm text-muted-foreground">Break-even CPA</span>
                    <span className="text-sm font-semibold tabular-nums">{intelligence.breakEvenCpa === null ? '—' : money(intelligence.breakEvenCpa)}</span>
                  </div>
                  <div className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                    <span className="text-sm text-muted-foreground">Gross margin</span>
                    <span className="text-sm font-semibold tabular-nums">{intelligence.grossMargin === null ? '—' : `${(intelligence.grossMargin * 100).toFixed(1)}%`}</span>
                  </div>
                  <div className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                    <span className="text-sm text-muted-foreground">Avg attribution confidence</span>
                    <span className="text-sm font-semibold tabular-nums">
                      {intelligence.attributionConfidence?.avg ?? 0}%
                      <span className="ml-1 text-xs font-normal text-muted-foreground">
                        ({(Object.values(intelligence.attributionConfidence?.byMethod ?? {}) as number[]).reduce((s, n) => s + n, 0)} attributed)
                      </span>
                    </span>
                  </div>
                  <p className="rounded-[4px] border bg-muted/40 p-3 text-xs text-muted-foreground">{intelligence.explainProfit?.text}</p>
                </div>
                <div className="lg:col-span-2">
                  <p className="mb-2 text-xs text-muted-foreground">ROI trend · daily (revenue − cost) / cost</p>
                  {roiSeries.length === 0 || roiSeries.every((d: any) => !d.roi && !d.cost) ? (
                    <p className="py-8 text-center text-sm text-muted-foreground">
                      No data yet — sync an ad account and run "Recalculate summaries" in Reports.
                    </p>
                  ) : (
                    <div className="flex h-32 items-end gap-[2px]">
                      {roiSeries.map((d: any) => {
                        const roi = d.roi ?? 0
                        return (
                          <div key={d.date} className="flex flex-1 items-end">
                            <div
                              className={`w-full rounded-t ${roi >= 0 ? 'bg-success/80' : 'bg-danger/70'}`}
                              style={{ height: `${(Math.abs(roi) / maxAbsRoi) * 100}%`, minHeight: 2 }}
                              title={`${d.date} · ROI ${d.roi === null ? 'N/A' : `${d.roi.toFixed(2)}x`} · cost ${money(d.cost)}`}
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="mt-4 grid gap-4 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="text-base">Daily revenue vs spend</CardTitle>
              <CardDescription>BDT revenue · platform spend</CardDescription>
            </CardHeader>
            <CardContent>
              {rows.length === 0 || rows.every((r) => !r.revenue && !r.spend) ? (
                <div className="py-6 text-center">
                  <p className="text-sm text-muted-foreground">No revenue or spend in this period yet.</p>
                  <Link to="/op/marketing/connections"><Button variant="outline" size="sm" className="mt-2 h-8 text-xs">Connect an ad account</Button></Link>
                </div>
              ) : (
                <div className="flex h-48 items-end gap-1">
                  {rows.map((r) => (
                    <div key={r.date} className="group relative flex-1">
                      <div
                        className="w-full rounded-t bg-primary/30 transition-colors group-hover:bg-primary/50"
                        style={{ height: `${Math.max(2, (r.revenue / Math.max(...rows.map(x => x.revenue), 1)) * 160)}px` }}
                        title={`${r.date} · revenue ${money(r.revenue)}`}
                      />
                      <div
                        className="w-full rounded-t bg-danger/60"
                        style={{ height: `${Math.max(1, (r.spend / Math.max(...rows.map(x => x.revenue), 1)) * 160)}px` }}
                        title={`${r.date} · spend ${money(r.spend)}`}
                      />
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Financial position</CardTitle>
              <CardDescription>Marketing prepaid balance</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {fundingSummary && fundingSummary.length > 0 && (
                <div className="rounded-[4px] border bg-muted/40 px-3 py-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Total prepaid</span>
                    <span className="text-lg font-semibold tabular-nums">{money(totalPrepaid)}</span>
                  </div>
                  <div className="mt-1 flex gap-4 text-xs text-muted-foreground">
                    <span>Received {money(totalReceived)}</span>
                    <span>Consumed {money(totalConsumed)}</span>
                  </div>
                </div>
              )}
              {fundingSummary && fundingSummary.length === 0 && (
                <p className="text-sm text-muted-foreground">No funding entries yet.</p>
              )}
              {(fundingSummary ?? []).map((f) => (
                <div key={f.adAccountId} className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                  <div>
                    <p className="text-sm font-medium">{f.adAccountName ?? 'Ad account'}</p>
                    <p className="text-xs text-muted-foreground">
                      received {money(f.receivedAmount)} · consumed {money(f.consumedAmount)}
                    </p>
                  </div>
                  <Badge variant="secondary">{money(f.remainingAmount)} left</Badge>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <CardTitle className="text-base">Recent campaigns</CardTitle>
              <Link to="/op/marketing/campaigns">
                <Button variant="outline" size="sm">All campaigns</Button>
              </Link>
            </CardHeader>
            <CardContent>
              {campaignsLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
              {(campaigns?.data ?? []).length === 0 && !campaignsLoading && (
                <div className="py-4 text-center">
                  <p className="text-sm text-muted-foreground">No synced campaigns yet.</p>
                  <Link to="/op/marketing/connections"><Button variant="outline" size="sm" className="mt-2 h-8 text-xs">Connect a platform</Button></Link>
                </div>
              )}
              {(campaigns?.data ?? []).length > 0 && (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Campaign</TableHead>
                      <TableHead>Account</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Orders</TableHead>
                      <TableHead className="text-right">Revenue</TableHead>
                      <TableHead className="text-right">ROAS</TableHead>
                      <TableHead>Verdict</TableHead>
                      <TableHead className="text-right">Last sync</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(campaigns?.data ?? []).map((c) => {
                      const perf = campaignPerfMap.get(c.id)
                      return (
                        <TableRow key={c.id}>
                          <TableCell>
                            <Link to="/op/marketing/campaigns/$id" params={{ id: c.id }} className="font-medium hover:underline">
                              {c.name}
                            </Link>
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">{c.adAccount?.name}</TableCell>
                          <TableCell>
                            <Badge variant={c.isArchived ? 'secondary' : c.status === 'ACTIVE' ? 'default' : 'outline'}>
                              {campaignStatusLabel(c.effectiveStatus ?? c.status)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{perf?.store?.orders ?? c._count?.orderAttributions ?? 0}</TableCell>
                          <TableCell className="text-right tabular-nums text-sm">{perf?.store?.revenue ? money(perf.store.revenue) : '—'}</TableCell>
                          <TableCell className="text-right tabular-nums text-sm">{perf?.store?.roas != null ? `${perf.store.roas.toFixed(2)}x` : '—'}</TableCell>
                          <TableCell>{verdictBadge(perf?.verdict)}</TableCell>
                          <TableCell className="text-right text-muted-foreground text-sm">{fmtDate(c.lastSyncedAt)}</TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Ad accounts</CardTitle>
              <CardDescription>Sync state</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {(accounts?.data ?? []).length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No ad accounts. <Link to="/op/marketing/ad-accounts" className="text-primary underline">Add one</Link>.
                </p>
              )}
              {(accounts?.data ?? []).map((a) => (
                <div key={a.id} className="flex items-center justify-between rounded-[4px] border px-3 py-2">
                  <div>
                    <p className="text-sm font-medium">{a.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {a.providerAccountId} · {a.currency}{a.lastSyncAt ? ` · synced ${fmtDate(a.lastSyncAt)}` : ''}
                    </p>
                  </div>
                  <Badge variant={a.syncStatus?.status === 'running' ? 'default' : a.syncStatus?.status === 'error' ? 'destructive' : 'secondary'}>
                    {syncStatusLabel(a.syncStatus?.status)}
                  </Badge>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>

        <div className="mt-4 rounded-[4px] border bg-muted/40 p-3 text-xs text-muted-foreground">
          <RefreshCw className="mr-1 inline h-3 w-3" />
          Numbers come from recorded rows (insights, attributions, allocations) and are reproducible. Use the
          <Link to="/op/marketing/reports" className="mx-1 text-primary underline">Reports</Link>
          page to re-run summaries or allocations after data fixes.
          <BadgeDollarSign className="ml-2 inline h-3 w-3" /> Funding posts a journal entry (marketing expense) once confirmed — it flows into the P&amp;L.
        </div>
      </Main>
    </>
  )
}