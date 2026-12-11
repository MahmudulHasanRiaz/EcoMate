import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Megaphone } from 'lucide-react'
import { marketingApi, money, fmtDate } from './api'
import {
  ProductAssignmentCell, StatusToggle, DateRangeFilter, presetRange, type DateRange,
} from './product-assignment'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import {
  Table, TableHeader, TableRow, TableHead, TableBody, TableCell,
} from '@/components/ui/table'
import { Link, useParams } from '@tanstack/react-router'
import { MarketingAccessGate } from './access'

export function MarketingCampaignDetail() {
  return (
    <MarketingAccessGate title="Campaign">
      <MarketingCampaignDetailPage />
    </MarketingAccessGate>
  )
}

function MarketingCampaignDetailPage() {
  const params = useParams({ from: '/_authenticated/op/marketing/campaigns/$id' }) as { id: string }
  const queryClient = useQueryClient()
  const [range, setRange] = useState<DateRange>(() => presetRange(14))
  const { fromDate: from, toDate } = range

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['marketing-campaign', params.id] })
    queryClient.invalidateQueries({ queryKey: ['marketing-campaigns'] })
  }

  const { data: campaign } = useQuery({
    queryKey: ['marketing-campaign', params.id, from, toDate],
    queryFn: () => marketingApi.campaigns.get(params.id, { fromDate: from, toDate }).then(r => r.data),
  })

  const { data: perf } = useQuery({
    queryKey: ['marketing-campaign-perf', params.id, from, toDate],
    queryFn: () => marketingApi.campaigns.performance(params.id, { fromDate: from, toDate }).then(r => r.data),
  })

  const { data: insights } = useQuery({
    queryKey: ['marketing-insights', params.id, from],
    queryFn: () => marketingApi.insights({ campaignId: params.id, fromDate: from, toDate, page: 1, perPage: 60 }).then(r => r.data),
  })

  const store = perf?.store
  const platform = perf?.platform

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Megaphone className="h-5 w-5" />
          <h1 className="text-lg font-semibold">{campaign?.name ?? 'Campaign'}</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Link to="/op/marketing/campaigns">
            <button className="text-sm text-muted-foreground hover:underline">Back</button>
          </Link>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className="mb-3">
          <DateRangeFilter value={range} onChange={setRange} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card>
            <CardContent className="p-5">
              <p className="text-sm font-medium text-muted-foreground">Platform spend</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">{money(platform?.spend)}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {platform?.impressions ?? 0} impressions · {platform?.clicks ?? 0} clicks
                {platform?.purchases !== undefined ? ` · ${platform.purchases} purchases` : ''}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <p className="text-sm font-medium text-muted-foreground">Platform ROAS</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">{platform?.roas ? `${platform.roas.toFixed(2)}x` : '—'}</p>
              <p className="mt-1 text-xs text-muted-foreground">keyed on platform purchase value</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <p className="text-sm font-medium text-muted-foreground">Attributed store revenue</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">{money(store?.revenue)}</p>
              <p className="mt-1 text-xs text-muted-foreground">{store?.orders ?? 0} orders attributed</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <p className="text-sm font-medium text-muted-foreground">Marketing cost</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">{money(store?.marketingCost)}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                profit {money(store?.profit)} · store ROAS {store?.roas ? `${store.roas.toFixed(2)}x` : '—'} · AOV {money(store?.aov)}
              </p>
            </CardContent>
          </Card>
        </div>

        <Card className="mt-4">
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base">Daily insights</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead className="text-right">Impressions</TableHead>
                  <TableHead className="text-right">Clicks</TableHead>
                  <TableHead className="text-right">Spend</TableHead>
                  <TableHead className="text-right">Purchases</TableHead>
                  <TableHead className="text-right">Purchase value</TableHead>
                  <TableHead className="text-right">ROAS</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(insights?.data ?? []).length === 0 && (
                  <TableRow><TableCell colSpan={7} className="py-6 text-center text-sm text-muted-foreground">
                    No insights in this window. Sync the ad account to pull them.
                  </TableCell></TableRow>
                )}
                {(insights?.data ?? []).map((i) => (
                  <TableRow key={i.id}>
                    <TableCell className="text-sm">{fmtDate(i.date)}</TableCell>
                    <TableCell className="text-right tabular-nums">{i.impressions}</TableCell>
                    <TableCell className="text-right tabular-nums">{i.clicks}</TableCell>
                    <TableCell className="text-right tabular-nums">{Number(i.spend).toFixed(2)}</TableCell>
                    <TableCell className="text-right tabular-nums">{i.purchases}</TableCell>
                    <TableCell className="text-right tabular-nums">{i.purchaseValue != null ? Number(i.purchaseValue).toFixed(2) : '—'}</TableCell>
                    <TableCell className="text-right tabular-nums">{i.roas != null ? `${Number(i.roas).toFixed(2)}x` : '—'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card className="mt-4">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Ad sets &amp; ads</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>On</TableHead>
                  <TableHead>Ad set / ad</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Spend</TableHead>
                  <TableHead className="hidden md:table-cell">Product</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(campaign?.adSets ?? []).length === 0 && (
                  <TableRow><TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">
                    No ad sets synced yet.
                  </TableCell></TableRow>
                )}
                {(campaign?.adSets ?? []).flatMap((adSet) => [
                  <TableRow key={adSet.id} className="bg-muted/30">
                    <TableCell>
                      <StatusToggle level="adSet" entityId={adSet.id} entityName={adSet.name}
                        status={adSet.status} isArchived={adSet.isArchived} onChanged={invalidate} />
                    </TableCell>
                    <TableCell>
                      <p className="text-sm font-medium">{adSet.name}</p>
                      <p className="text-xs text-muted-foreground">{adSet.providerAdSetId} · ad set</p>
                    </TableCell>
                    <TableCell><Badge variant="outline">{adSet.effectiveStatus ?? adSet.status}</Badge></TableCell>
                    <TableCell className="text-right tabular-nums">
                      {adSet.spend != null ? money(Number(adSet.spend)) : '—'}
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      <ProductAssignmentCell level="adSet" entityId={adSet.id} entityName={adSet.name}
                        assignment={adSet} onChanged={invalidate} />
                    </TableCell>
                  </TableRow>,
                  ...(adSet.ads ?? []).map((ad) => (
                    <TableRow key={ad.id}>
                      <TableCell>
                        <StatusToggle level="ad" entityId={ad.id} entityName={ad.name}
                          status={ad.status} isArchived={ad.isArchived} onChanged={invalidate} />
                      </TableCell>
                      <TableCell className="pl-8">
                        <p className="text-sm">{ad.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {ad.providerAdId}{ad.creativeName ? ` · ${ad.creativeName}` : ''}
                        </p>
                      </TableCell>
                      <TableCell><Badge variant="outline">{ad.effectiveStatus ?? ad.status}</Badge></TableCell>
                      <TableCell className="text-right tabular-nums">
                        {ad.spend != null ? money(Number(ad.spend)) : '—'}
                      </TableCell>
                      <TableCell className="hidden md:table-cell">
                        <ProductAssignmentCell level="ad" entityId={ad.id} entityName={ad.name}
                          assignment={ad} onChanged={invalidate} />
                      </TableCell>
                    </TableRow>
                  )),
                ])}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card className="mt-4">
          <CardContent className="space-y-2 p-5">
            <CardDescription>Campaign metadata</CardDescription>
            <div className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <p><span className="text-muted-foreground">Status</span> <Badge variant="outline">{campaign?.effectiveStatus ?? campaign?.status}</Badge></p>
              <p><span className="text-muted-foreground">Objective</span> {campaign?.objective ?? '—'}</p>
              <p><span className="text-muted-foreground">Daily budget</span> {campaign?.dailyBudget ? `${campaign.dailyBudget} ${campaign.adAccount?.providerAccountId ? '' : ''}` : '—'}</p>
              <p><span className="text-muted-foreground">Last synced</span> {fmtDate(campaign?.lastSyncedAt)}</p>
            </div>
            {campaign && (
              <div className="flex flex-wrap items-center gap-4 border-t pt-3">
                <span className="flex items-center gap-2 text-sm">
                  <StatusToggle level="campaign" entityId={campaign.id} entityName={campaign.name}
                    status={campaign.status} isArchived={campaign.isArchived} onChanged={invalidate} />
                  {campaign.status === 'ACTIVE' && !campaign.isArchived ? 'Running' : 'Off'}
                </span>
                <span className="flex items-center gap-2 text-sm">
                  <span className="text-muted-foreground">Product</span>
                  <ProductAssignmentCell level="campaign" entityId={campaign.id} entityName={campaign.name}
                    assignment={campaign} onChanged={invalidate} />
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      </Main>
    </>
  )
}