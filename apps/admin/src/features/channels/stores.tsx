import { useState } from 'react'
import { useSearch } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertTriangle, ExternalLink, Globe, Plus, RefreshCw, Search } from 'lucide-react'
import { storesApi, type StoreResponse } from './api'
import { STORES_KEYS, invalidateChannelCounts, useStores } from './hooks'
import { useSyncAll, useSyncIssues } from './sync-hooks'
import { StoreConnectDialog } from './store-connect-dialog'
import { StoreReconnectDialog } from './store-reconnect-dialog'
import { ChannelStoreDetail } from './store-detail'
import { SyncCenter } from './sync-center'
import { ChannelsBrandScope, CountSkeleton, Pill, cleanChannelText, fmtDateTime, humanize, isStoreSyncStale, useChannelBrandStyle } from './channel-pages'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { MediaPicker } from '@/components/media-picker'
import { SafeImage } from '@/components/safe-image'
import { mediaUrl } from '@/features/media/api'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { EcoMateWebsiteList } from './websites/website-list'
import { WebsiteSettingsPage } from './websites/website-settings'
import { countWebsites, websitesApi } from './websites/api'

const isProblem = (s: StoreResponse) => s.status !== 'CONNECTED' || s.healthState === 'ERROR' || s.healthState === 'ATTENTION_REQUIRED' || !s.autoSyncEnabled || (s.openIssues ?? 0) > 0 || isStoreSyncStale(s)
const statusOf = (s: StoreResponse): { label: string; tone: 'g' | 'r' | 'a'; detail?: string } =>
  s.status === 'PENDING' ? { label: 'Pending', tone: 'a', detail: 'Setup not finished' }
  : s.status === 'DISCONNECTED' ? { label: 'Disconnected', tone: 'r', detail: s.lastError ? cleanChannelText(s.lastError) : undefined }
  : s.status !== 'CONNECTED' ? { label: humanize(s.status), tone: 'r', detail: s.lastError ? cleanChannelText(s.lastError) : undefined }
  : !s.autoSyncEnabled ? { label: 'Sync off', tone: 'a', detail: 'Stock not updating' }
  : s.healthState === 'ERROR' ? { label: 'Sync error', tone: 'r', detail: s.lastError ? cleanChannelText(s.lastError) : undefined }
  : (s.openIssues ?? 0) > 0 ? { label: 'Needs attention', tone: 'a', detail: `${s.openIssues} open issue${s.openIssues===1?'':'s'}` }
  : s.healthState === 'ATTENTION_REQUIRED' ? { label: 'Needs attention', tone: 'a', detail: s.lastError ? cleanChannelText(s.lastError) : undefined }
  : isStoreSyncStale(s) ? { label: 'Needs attention', tone: 'a', detail: s.lastSyncAt ? `Last sync ${fmtDateTime(s.lastSyncAt)}` : 'No sync yet' }
  : { label: 'Connected', tone: 'g' }
const providerLabel = (k: string) => k === 'WOOCOMMERCE' ? 'WooCommerce' : k === 'SHOPIFY' ? 'Shopify' : 'Custom'
const tileCls = (k: string) => k === 'SHOPIFY' ? 'bg-emerald-600' : k === 'WOOCOMMERCE' ? 'bg-violet-700' : 'bg-slate-600'
export function ChannelsStores() {
  // Per-website settings: /op/channels/website?website=<id>&section=<id>
  // Reactive router search: the gear link is a same-route search-only
  // navigation, so reading window.location once never re-renders.
  const search = useSearch({ strict: false }) as {
    website?: string
    section?: string
  }
  if (search.website) {
    return <WebsiteSettingsPage websiteId={search.website} section={search.section} />
  }
  if (search.section) return <DefaultWebsiteSettings section={search.section} />
  return <ChannelsStoresList />
}

/** Old settings URLs / search entries carry only a section: open the
 *  default website's settings at that section. */
function DefaultWebsiteSettings({ section }: { section: string }) {
  const { data } = useQuery({ queryKey: ['websites'], queryFn: websitesApi.list })
  const target = data?.find((w) => w.isDefault) ?? data?.[0]
  if (!target) return <ChannelsStoresList />
  return <WebsiteSettingsPage websiteId={target.id} section={section} />
}

function ChannelsStoresList() {
  const brandStyle = useChannelBrandStyle()
  const queryClient = useQueryClient()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [disconnectStore, setDisconnectStore] = useState<StoreResponse | null>(null)
  const [reconnectStore, setReconnectStore] = useState<StoreResponse | null>(null)
  const [selected, setSelected] = useState<StoreResponse | null>(null)
  const [logoStore, setLogoStore] = useState<StoreResponse | null>(null)
  const [view, setView] = useState<'stores' | 'issues'>(() => new URLSearchParams(window.location.search).get('view') === 'issues' ? 'issues' : 'stores')
  const [filter, setFilter] = useState('All'); const [q, setQ] = useState('')
  const [sort, setSort] = useState('problems'); const [shown, setShown] = useState(25)
  const [scope, setScope] = useState('PRODUCT')
  // Internal storefront and external integration are separate entitlements:
  // either one keeps the Website channel visible; external data/actions
  // stay gated on admin_stores alone.
  const hasInternal = useEntitlementsStore(st => st.hasFeature('storefront'))
  const hasExternal = useEntitlementsStore(st => st.hasFeature('admin_stores'))
  const { data: stores, isLoading: storesLoading } = useStores(hasExternal)
  const isLoading = hasExternal && storesLoading
  const { data: issues, isLoading: issuesLoading } = useSyncIssues('OPEN', hasExternal)
  const syncAll = useSyncAll()
  const external = (stores ?? []).filter(s => s.kind !== 'NATIVE')
  // Header counts include the native EcoMate Websites (the
  // external-only counts read 0 for a native-only tenant); the
  // Stores card below stays external-only and says so.
  const { data: websites } = useQuery({
    queryKey: ['websites'], queryFn: websitesApi.list, enabled: hasInternal,
  })
  const native = countWebsites(hasInternal ? websites : undefined)
  const problems = external.filter(isProblem)
  const connected = external.filter(s => s.status === 'CONNECTED')
  const pending = external.filter(s => s.status === 'PENDING')
  const counts: Record<string, number> = { All: external.length, Problems: problems.length,
    Connected: connected.length, Disconnected: external.filter(s => s.status === 'DISCONNECTED').length }
  const rows = external
    .filter(s => filter === 'All' ? true : filter === 'Problems' ? isProblem(s)
      : filter === 'Connected' ? s.status === 'CONNECTED' : s.status === 'DISCONNECTED')
    .filter(s => (s.name + (s.domainNormalised ?? '')).toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name)
      : sort === 'sync' ? String(b.lastSyncAt ?? '').localeCompare(String(a.lastSyncAt ?? ''))
      : sort === 'orders' ? (b.ordersToday ?? 0) - (a.ordersToday ?? 0)
      : Number(isProblem(b)) - Number(isProblem(a)))
  const logoMut = useMutation({
    mutationFn: (v: { id: string; logoUrl: string }) => storesApi.update(v.id, { logoUrl: v.logoUrl }),
    onSuccess: () => { toast.success('Store logo saved'); setLogoStore(null); queryClient.invalidateQueries({ queryKey: STORES_KEYS.all }) },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Logo save failed'),
  })
  const disconnectMut = useMutation({
    mutationFn: (id: string) => storesApi.disconnect(id),
    onSuccess: () => { toast.success('Store disconnected — identity, mappings and history retained'); setDisconnectStore(null)
      invalidateChannelCounts(queryClient) },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Disconnect failed'),
  })
  return (<ChannelsBrandScope>
    <Header fixed><div className="flex items-center gap-2"><span className="flex h-8 w-8 items-center justify-center rounded-[4px] bg-primary/10 text-primary-ink"><Globe className="h-5 w-5" /></span><h1 className="font-semibold">Website</h1></div>
      <div className="ml-auto flex items-center gap-2"><ThemeSwitch /><ProfileDropdown /></div></Header>
    <Main><div className="mx-auto w-full max-w-[1560px]">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          {/* Loading shows a placeholder, never a false 0 — the Overview tab
              already does this, and a transient 0 here is read as a wrong
              count (the Sales Channels count-mismatch report). */}
          <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-full bg-emerald-500" />{isLoading ? <CountSkeleton /> : <b className="text-foreground">{connected.length + native.active}</b>} connected</span>
          {!isLoading && !!(pending.length + native.pending) && <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-full bg-amber-500" /><b className="text-foreground">{pending.length + native.pending}</b> pending</span>}
          <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-full bg-destructive" />{isLoading ? <CountSkeleton /> : <b className="text-foreground">{problems.length}</b>} need attention</span>
          <span>{isLoading ? <CountSkeleton /> : `${external.length + native.total} websites total`}</span>
        </div>
        {hasExternal && <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="w-40 shrink-0"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" value={scope} onChange={setScope}
            options={[{ id: 'PRODUCT', label: 'Products' }, { id: 'ORDERS', label: 'Orders' }]} /></div>
          <Button variant="outline" className="h-9 rounded-[4px]" disabled={syncAll.isPending}
            onClick={() => syncAll.mutate(scope as 'PRODUCT' | 'ORDERS', {
              onSuccess: () => toast.success('Sync started'), onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Sync failed') })}>
            <RefreshCw className="mr-1 h-4 w-4" />Sync all</Button>
          <Button className="h-9 rounded-[4px]" onClick={() => setDialogOpen(true)}><Plus className="mr-1 h-4 w-4" />Connect store</Button>
        </div>}
      </div>
      {!!problems.length && view === 'stores' && <div className="mb-3 flex items-center gap-2.5 rounded-[4px] border border-destructive bg-destructive/10 px-2.5 py-2 text-sm">
        <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[4px] bg-destructive text-white"><AlertTriangle className="h-4 w-4" /></span>
        <p className="min-w-0 flex-1 break-words leading-snug"><b>{`${problems.length} store${problems.length > 1 ? 's' : ''} need attention`}</b>
          {' — '}{[pending.length && `${pending.length} pending setup`,
            problems.filter(s => s.status === 'DISCONNECTED').length && `${problems.filter(s => s.status === 'DISCONNECTED').length} disconnected`,
            problems.filter(s => s.status !== 'CONNECTED' && s.status !== 'PENDING' && s.status !== 'DISCONNECTED').length && `${problems.filter(s => s.status !== 'CONNECTED' && s.status !== 'PENDING' && s.status !== 'DISCONNECTED').length} not connected`,
            problems.filter(s => s.status === 'CONNECTED' && !s.autoSyncEnabled).length && `${problems.filter(s => s.status === 'CONNECTED' && !s.autoSyncEnabled).length} sync off`,
            problems.filter(s => s.healthState === 'ERROR').length && `${problems.filter(s => s.healthState === 'ERROR').length} sync error`, problems.filter(isStoreSyncStale).length && `${problems.filter(isStoreSyncStale).length} stale sync`, problems.reduce((a,s)=>a+(s.openIssues??0),0) && `${problems.reduce((a,s)=>a+(s.openIssues??0),0)} open issues`].filter(Boolean).join(', ') || 'check store status'}.</p>
        <Button size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => setFilter('Problems')}>View problems</Button></div>}
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <div className="flex rounded-[4px] border bg-background p-0.5">
          {(['stores', 'issues'] as const).map(v => <Button key={v} size="sm" variant={view === v ? 'default' : 'ghost'}
            className="h-[30px] rounded-[2px] px-3 capitalize rounded-[4px]" onClick={() => setView(v)}>{v}
            {v === 'issues' && (issuesLoading ? <span className="ml-1"><CountSkeleton /></span> : !!issues?.length && <span className="ml-1 rounded-full bg-destructive px-1.5 text-[11px] font-extrabold text-white">{issues.length}</span>)}
          </Button>)}
        </div>
        {view === 'stores' && <><div className="relative min-w-52 flex-1"><Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input type="search" name="website-store-search" autoComplete="off" className="h-9 rounded-[4px] pl-8" placeholder="Search stores…" value={q} onChange={e => setQ(e.target.value)} /></div>
        <div className="flex flex-wrap gap-1.5">
          {['All', 'Problems', 'Connected', 'Disconnected'].map(f =>
            <Button key={f} size="sm" variant={filter === f ? 'default' : 'outline'} className="h-9 rounded-[4px] px-3"
              onClick={() => setFilter(f)}>{f}<span className="ml-1 rounded-full bg-muted px-1.5 text-[11px] font-extrabold text-foreground">{isLoading ? <CountSkeleton /> : counts[f]}</span></Button>)}
        </div></>}
      </div>
      {hasInternal && view === 'stores' && <EcoMateWebsiteList />}
      {view === 'issues' ? <SyncCenter embedded initialTab="issues" /> : <Card className="rounded-[4px] shadow-none"><CardContent className="p-0">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <h2 className="text-[13px] font-extrabold">External stores</h2>
          <span className="text-xs font-semibold text-muted-foreground">{isLoading ? <CountSkeleton /> : <>{rows.length} of {external.length} stores</>}</span>
          <span className="flex-1" />
          <div className="w-44 shrink-0"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" value={sort} onChange={setSort} options={[
            { id: 'problems', label: 'Problems first' }, { id: 'name', label: 'Name A–Z' }, { id: 'orders', label: 'Most orders today' }, { id: 'sync', label: 'Last sync' }]} /></div>
        </div>
{isLoading && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
        {rows.slice(0, shown).map(store => { const st = statusOf(store); return (
          <div key={store.id} className="flex min-h-[52px] flex-wrap items-center gap-2.5 border-b px-3 py-2 last:border-0 hover:bg-muted/40">
            <button type="button" title="Change store logo" onClick={() => setLogoStore(store)} className="shrink-0">
              {store.logoUrl ? <SafeImage src={mediaUrl(store.logoUrl)} alt="" className="h-[34px] w-[34px] rounded-[4px] object-cover" />
                : <span className={`flex h-[34px] w-[34px] items-center justify-center rounded-[4px] text-sm font-extrabold text-white ${tileCls(store.kind)}`}>{store.name.slice(0, 1).toUpperCase()}</span>}
            </button>
            <button className="min-w-0 flex-1 text-left" onClick={() => setSelected(store)}>
              <span className="flex min-w-0 items-center gap-1.5 break-words text-sm font-bold leading-snug">{store.name}
                {store.domainNormalised && <a href={`https://${store.domainNormalised}`} target="_blank" rel="noreferrer" title="Visit store"
                  onClick={e => e.stopPropagation()}
                  className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[2px] text-muted-foreground hover:bg-primary/10 hover:text-primary-ink">
                  <ExternalLink className="h-3.5 w-3.5" /></a>}
              </span>
              <span className="block min-w-0 break-all text-xs leading-snug text-muted-foreground">{store.domainNormalised ?? '—'} · {providerLabel(store.kind)}</span>
            </button>
            <span className="w-[170px] shrink-0 max-md:order-3 max-md:w-full max-md:pl-[44px]">
              <Pill tone={st.tone}>{st.label}</Pill>
              {st.detail && <span className={`mt-0.5 block min-w-0 break-words text-[11.5px] font-semibold leading-snug ${st.tone === 'a' ? 'text-amber-600 dark:text-amber-400' : 'text-destructive'}`}>{st.detail}</span>}
            </span>
            <span className="hidden w-[96px] shrink-0 text-right min-[1100px]:block">
              <span className="block text-[13px] font-extrabold">{store.ordersToday ?? 0}</span>
              <span className="block text-[11px] text-muted-foreground">orders today</span>
            </span>
            <span className="hidden w-[96px] shrink-0 text-right min-[1100px]:block">
              <span className="block text-[13px] font-extrabold">{(store.productsCount ?? 0).toLocaleString()}</span>
              <span className="block text-[11px] text-muted-foreground">products</span>
            </span>
            <span className="hidden w-[92px] shrink-0 min-[1380px]:block">
              <span className="mb-[3px] block text-[10.5px] font-semibold text-muted-foreground">Sync health</span>
              <span className="flex gap-[2px]">{(store.healthDots ?? []).map((d, i) =>
                <i key={i} title={d} className={`h-[9px] flex-1 rounded-[2px] ${d === 'SUCCESS' ? 'bg-emerald-500' : d === 'FAILED' ? 'bg-destructive' : d === 'PARTIAL' ? 'bg-amber-500' : 'bg-muted-foreground/40'}`} />)}
                {!(store.healthDots ?? []).length && <span className="text-[11px] text-muted-foreground">No runs yet</span>}</span>
            </span>
            <span className="hidden w-[132px] shrink-0 text-right md:block">
              <span className="block break-words text-[11.5px] font-bold leading-snug">{fmtDateTime(store.lastSyncAt)}</span>
              <span className="block text-[11px] text-muted-foreground">last sync</span>
            </span>
            {store.status === 'DISCONNECTED'
              ? <Button size="sm" className="h-8 rounded-[4px]" onClick={() => setReconnectStore(store)}>Reconnect</Button>
              : <Button size="sm" variant="ghost" className="h-8 rounded-[4px] text-destructive" onClick={() => setDisconnectStore(store)}>Disconnect</Button>}
          </div>) })}
        {!isLoading && !rows.length && hasExternal && <p className="p-9 text-center text-[13px] font-semibold text-muted-foreground">No stores match. Try a different search or filter.</p>}
        {!!rows.length && <div className="flex items-center border-t px-3 py-2">
          <span className="text-xs font-semibold text-muted-foreground">{`Showing ${Math.min(shown, rows.length)} of ${rows.length}`}</span>
          <span className="flex-1" />
          {shown < rows.length && <Button size="sm" variant="ghost" className="h-8 rounded-[4px]" onClick={() => setShown(shown + 25)}>Load more stores</Button>}
        </div>}
      </CardContent></Card>}
    </div></Main>
    <MediaPicker open={!!logoStore} onOpenChange={v => !v && setLogoStore(null)} multiple={false}
      selected={logoStore?.logoUrl ? [logoStore.logoUrl] : []}
      onSelect={m => logoStore && logoMut.mutate({ id: logoStore.id, logoUrl: m[0] ?? '' })} />
    <StoreConnectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    <StoreReconnectDialog store={reconnectStore} onClose={() => setReconnectStore(null)} />
    <ConfirmDialog open={disconnectStore !== null} onOpenChange={v => { if (!v) setDisconnectStore(null) }} destructive
      title={disconnectStore ? `Disconnect ${disconnectStore.name}?` : 'Disconnect store?'}
      desc={disconnectStore ? `${disconnectStore.domainNormalised ?? disconnectStore.name} will stop syncing and webhooks will be rejected. Identity, credentials, mappings, orders and history are retained for reconnect.` : ''}
      confirmText="Disconnect" handleConfirm={() => disconnectStore && disconnectMut.mutate(disconnectStore.id)} isLoading={disconnectMut.isPending} />
    {selected && <Dialog open onOpenChange={v => !v && setSelected(null)}>
      <DialogContent showCloseButton={false} style={brandStyle} className="h-[90dvh] w-[96vw] max-w-[1240px] overflow-hidden rounded-[4px] p-0">
        <ChannelStoreDetail embeddedId={selected.id} onClose={() => setSelected(null)} />
      </DialogContent></Dialog>}
  </ChannelsBrandScope>)
}
