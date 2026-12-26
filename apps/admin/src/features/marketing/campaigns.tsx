import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Download, Search, Megaphone } from 'lucide-react'

import { marketingApi, money, fmtDate, apiErrorMessage, isCampaignRunning } from './api'
import { campaignStatusLabel } from './index'
import {
  ProductAssignmentCell,
  StatusToggle,
  DateRangeFilter,
  presetRange,
  type DateRange,
} from './product-assignment'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { SearchableSelect } from '@/components/ui/searchable-select'
import {
  Table, TableHeader, TableRow, TableHead, TableBody, TableCell,
} from '@/components/ui/table'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Link } from '@tanstack/react-router'
import { MarketingAccessGate, useMarketingAccess } from './access'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { fetchAllPages } from '@/lib/fetch-all-pages'
import { downloadCsv, toCsv } from '@/lib/csv'
import { Checkbox } from '@/components/ui/checkbox'

const STATUS_FILTERS = [
  { value: 'all', label: 'All campaigns' },
  { value: 'ACTIVE', label: 'Running' },
  { value: 'PAUSED', label: 'Off (paused)' },
  { value: 'ARCHIVED', label: 'Archived / old' },
  { value: 'DELETED', label: 'Deleted' },
]

export function MarketingCampaigns() {
  return (
    <MarketingAccessGate title="Campaigns">
      <MarketingCampaignsPage />
    </MarketingAccessGate>
  )
}

function MarketingCampaignsPage() {
  const queryClient = useQueryClient()
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const debouncedSearch = useDebouncedValue(search)
  const [adAccountId, setAdAccountId] = useState('')
  const [status, setStatus] = useState('all')
  const [range, setRange] = useState<DateRange>(() => presetRange(14))
  const [selected, setSelected] = useState<string[]>([])
  const { canManage } = useMarketingAccess()
  const perPage = 15

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['marketing-campaigns', page, debouncedSearch, adAccountId, status, range],
    queryFn: () =>
      marketingApi.campaigns
        .list({
          page,
          perPage,
          search: debouncedSearch || undefined,
          adAccountId: adAccountId || undefined,
          status: status === 'all' ? undefined : status,
          fromDate: range.fromDate,
          toDate: range.toDate,
        })
        .then((r) => r.data),
  })

  const { data: accounts, isLoading: accountsLoading } = useQuery({
    queryKey: ['marketing-ad-accounts-opt'],
    queryFn: () => fetchAllPages((page, perPage) => marketingApi.adAccounts.list({ page, perPage }).then((r) => r.data)).then((data) => ({ data })),
  })

  const invalidateCampaigns = () => {
    queryClient.invalidateQueries({ queryKey: ['marketing-campaigns'] })
  }

  const restoreMut = useMutation({
    mutationFn: (id: string) => marketingApi.campaigns.update(id, { isArchived: false }),
    onSuccess: () => {
      toast.success('Campaign restored — turn it on to resume delivery')
      invalidateCampaigns()
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Restore failed')),
  })

  const campaigns = data?.data ?? []
  const totalSpend = campaigns.reduce((sum, c) => sum + Number(c.spend ?? 0), 0)
  const hasSpend = campaigns.some((c) => c.spend != null)

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Megaphone className="h-5 w-5" />
          <h1 className="text-lg font-semibold">Campaigns</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="w-56 pl-8"
              placeholder="Search campaigns"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1) }}
              aria-label="Search campaigns"
            />
          </div>
          <div className="w-52">
            <SearchableSelect
              options={(accounts?.data ?? []).map((a) => ({
                id: a.id,
                label: a.name,
                subLabel: `${a.providerAccountId}${(a.connection.name ?? a.connection.platform?.name) ? ` · via ${a.connection.name ?? a.connection.platform?.name}` : ''}`,
              }))}
              value={adAccountId}
              onChange={(v) => { setAdAccountId(v); setPage(1) }}
              placeholder="All ad accounts"
              searchPlaceholder="Search ad accounts"
              emptyMessage="No ad accounts"
              loading={accountsLoading}
            />
          </div>
          <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1) }}>
            <SelectTrigger className="w-44" aria-label="Campaign status"><SelectValue /></SelectTrigger>
            <SelectContent>
              {STATUS_FILTERS.map((f) => (
                <SelectItem key={f.value} value={f.value}>{f.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="sm"
            onClick={() => { setSearch(''); setAdAccountId(''); setStatus('all'); setPage(1) }}
          >
            Reset
          </Button>
          <Button variant="outline" size="sm" disabled={campaigns.length === 0}
            onClick={() => {
              const rows = selected.length ? campaigns.filter((c) => selected.includes(c.id)) : campaigns
              downloadCsv('campaigns.csv', toCsv(
                ['Campaign', 'Account', 'Status', 'Spend', 'Purchases', 'Orders', 'Last sync'],
                rows.map((c) => [c.name, c.adAccount?.name ?? '', c.effectiveStatus ?? c.status,
                  c.spend ?? '', c.purchases ?? '', c._count?.orderAttributions ?? '',
                  String(c.lastSyncedAt ?? '').slice(0, 10)]),
              ))
            }}>
            <Download className="me-1 h-3.5 w-3.5" aria-hidden /> Export
          </Button>
          {selected.length > 0 && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              {selected.length} selected
              <Button variant="ghost" size="sm" className="h-7 text-xs" aria-label="Clear selection" onClick={() => setSelected([])}>Clear</Button>
            </span>
          )}
        </div>

        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <DateRangeFilter value={range} onChange={(r) => { setRange(r); setPage(1) }} />
          {hasSpend && (
            <p className="text-sm text-muted-foreground">
              Spend on this page{' '}
              <span className="font-medium text-foreground tabular-nums">{money(totalSpend)}</span>
            </p>
          )}
        </div>

        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox aria-label="Select all campaigns" checked={campaigns.length > 0 && selected.length === campaigns.length}
                      onCheckedChange={() => setSelected(selected.length === campaigns.length ? [] : campaigns.map((c) => c.id))} />
                  </TableHead>
                  <TableHead>On</TableHead>
                  <TableHead>Campaign</TableHead>
                  <TableHead className="hidden lg:table-cell">Account</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Spend</TableHead>
                  <TableHead className="hidden md:table-cell">Product</TableHead>
                  <TableHead className="hidden xl:table-cell text-right">Orders</TableHead>
                  <TableHead className="hidden xl:table-cell">Last sync</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading && (
                  <TableRow><TableCell colSpan={10} className="py-6 text-center text-sm text-muted-foreground">
                    Loading…
                  </TableCell></TableRow>
                )}
                {isError && (
                  <TableRow><TableCell colSpan={10} className="py-6 text-center text-sm text-muted-foreground">
                    Could not load campaigns.{' '}
                    <button type="button" className="text-primary underline" onClick={() => refetch()}>
                      Retry
                    </button>
                  </TableCell></TableRow>
                )}
                {!isLoading && !isError && campaigns.length === 0 && (
                  <TableRow><TableCell colSpan={10} className="py-6 text-center text-sm text-muted-foreground">
                    No campaigns match. Sync an ad account to pull them from the platform.
                  </TableCell></TableRow>
                )}
                {campaigns.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell>
                      <Checkbox aria-label={`Select campaign ${c.name}`} checked={selected.includes(c.id)}
                        onCheckedChange={() => setSelected((prev) => prev.includes(c.id) ? prev.filter((i) => i !== c.id) : [...prev, c.id])} />
                    </TableCell>
                    <TableCell>
                      {c.isArchived ? (
                        <Badge variant="secondary">Archived</Badge>
                      ) : (
                        <StatusToggle
                          level="campaign"
                          entityId={c.id}
                          entityName={c.name}
                          status={c.status}
                          isArchived={c.isArchived}
                          onChanged={invalidateCampaigns}
                        />
                      )}
                    </TableCell>
                    <TableCell>
                      <Link
                        to="/op/marketing/campaigns/$id"
                        params={{ id: c.id }}
                        className="font-medium hover:underline"
                      >
                        {c.name}
                      </Link>
                      <p className="text-xs text-muted-foreground">
                        {c.providerCampaignId}
                        {c.objective ? ` · ${c.objective}` : ''}
                      </p>
                    </TableCell>
                    <TableCell className="hidden text-sm lg:table-cell">{c.adAccount?.name ?? '—'}</TableCell>
                    <TableCell>
                      <Badge variant={c.isArchived ? 'secondary' : isCampaignRunning(c) ? 'success' : 'outline'}>
                        {campaignStatusLabel(c.effectiveStatus ?? c.status)}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {c.spend != null ? money(Number(c.spend)) : '—'}
                      {c.purchases != null && (
                        <p className="text-xs text-muted-foreground">{c.purchases} purchases</p>
                      )}
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      <ProductAssignmentCell
                        level="campaign"
                        entityId={c.id}
                        entityName={c.name}
                        assignment={c}
                        onChanged={invalidateCampaigns}
                      />
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums xl:table-cell">
                      {c._count?.orderAttributions ?? 0}
                    </TableCell>
                    <TableCell className="hidden text-sm xl:table-cell">{fmtDate(c.lastSyncedAt)}</TableCell>
                    <TableCell className="text-right">{c.isArchived && (<Button variant="outline" size="sm" disabled={!canManage || restoreMut.isPending} onClick={() => restoreMut.mutate(c.id)}>Restore</Button>)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="flex items-center justify-between border-t p-3">
              <p className="text-sm text-muted-foreground">
                Page {page} of {data?.totalPages ?? 1} · {data?.total ?? 0} campaigns
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" aria-label="Previous page" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                  Prev
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label="Next page"
                  disabled={page >= (data?.totalPages ?? 1)}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </Main>
    </>
  )
}
