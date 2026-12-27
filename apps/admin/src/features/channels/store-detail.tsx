import { useEffect, useMemo, useState } from 'react'
import { classifyApiError } from '@/lib/api-error'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { toast } from 'sonner'
import { AlertTriangle, Check, ExternalLink, History, Minus, Play, Plus, RefreshCw, Send, X } from 'lucide-react'
import { ChannelsBrandScope, Pill, cleanChannelText, fmtDateTime, humanize, isStoreSyncStale, isUuidLike, useChannelBrandStyle } from './channel-pages'
import { SafeImage } from '@/components/safe-image'
import { mediaUrl } from '@/features/media/api'
import { MediaPicker } from '@/components/media-picker'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { keepPreviousData, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type ColumnDef,
  flexRender,
  useTable,
} from '@tanstack/react-table'
import { adminTableFeatures, type AdminTableFeatures } from '@/components/data-table'
import { healthTone, storesApi, webhookEnsureOf, type OrderSyncRow, type StoreProductRow, type StoreResponse } from './api'
import { useStoreDetail, useStoreHealth, STORES_KEYS } from './hooks'
import { CapabilityNotice } from './components/capability-notice'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { handleServerError } from '@/lib/handle-server-error'
import { apiClient } from '@/lib/api-client'
import { productsApi, type ProductResponse } from '@/features/products/api'
import { ordersApi, type OrderResponse } from '@/features/orders/api'
import { distributionApi, availabilitySourceLabel } from './distribution-api'
import {
  failureSummary,
  runStatusTone,
  syncApi,
  type OverrideAuditItem,
  type SyncIssueResponse,
  type SyncRunResponse,
} from './sync-api'
import {
  SYNC_KEYS,
  useProductHistory,
  useStoreOverridesHistory,
  useStoreSyncAttempts,
  useStoreSyncIssues,
  useStoreSyncRuns,
} from './sync-hooks'
import { SyncRunDetail } from './sync-center'
import { StoreReconnectDialog } from './store-reconnect-dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { PushToStoreDialog } from './push-to-store-dialog'
import { visibleStatuses } from '@/features/order-statuses/api'

const TABS = ['Overview', 'Products', 'Orders', 'Sync', 'Activity'] as const

/**
 * Store detail (§11): Overview · Products · Orders · Synchronization ·
 * Settings · Activity. Overview + Settings shells stay as they were;
 * Products/Orders/Synchronization/Activity are live server-backed surfaces
 * over the verified P4/P6/P11 contracts (no backend changes here).
 */
/** Import entry button (§1.1): disabled unless the store is WOOCOMMERCE,
 * CONNECTED and not in error health, with a tooltip explaining why.
 * Outline variant — it sits alongside the outline sync triggers. */
function ImportProductsButton({ storeId, store, inMenu = false }: { storeId: string; store: StoreResponse; inMenu?: boolean }) {
  const settings = (store.settings ?? {}) as Record<string, any>
  const scopeOff = settings.syncScope?.products === false
  const pushOnly = settings.syncDirection?.products === 'push'
  const canImport = store.kind === 'WOOCOMMERCE' && store.status === 'CONNECTED' && store.healthState !== 'ERROR'
    && !scopeOff && !pushOnly
  if (canImport) {
    if (inMenu) {
      return (
        <DropdownMenuItem asChild className="min-w-0 whitespace-normal">
          <Link to="/op/channels/stores/$id/import" params={{ id: storeId }} className="block w-full min-w-0">Import products</Link>
        </DropdownMenuItem>
      )
    }
    return (
      <Link to="/op/channels/stores/$id/import" params={{ id: storeId }}>
        <Button className="rounded-[4px]" size="sm" variant="outline">Import products</Button>
      </Link>
    )
  }
  const reason = store.kind !== 'WOOCOMMERCE'
    ? 'Product import is available for WooCommerce stores in v1.'
    : store.status !== 'CONNECTED'
      ? 'Connect the store first — import needs a healthy connection.'
      : store.healthState === 'ERROR'
        ? 'The store is in error health — reconnect it first.'
        : scopeOff
          ? 'Product sync is off for this store — enable Products in Sync settings to import.'
          : 'Product sync direction is push only — import needs pull.'
  if (inMenu) {
    return (
      <DropdownMenuItem disabled className="min-w-0 whitespace-normal">
        <span className="block w-full min-w-0">
          <span className="block font-medium">Import products</span>
          <span className="mt-0.5 block min-w-0 break-words text-xs leading-snug text-muted-foreground">{reason}</span>
        </span>
      </DropdownMenuItem>
    )
  }
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Button className="rounded-[4px]" size="sm" variant="outline" disabled>Import products</Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>{reason}</TooltipContent>
      </Tooltip>
      <span className="ml-2 inline-block max-w-64 break-words align-middle text-xs leading-snug text-muted-foreground">{reason}</span>
    </TooltipProvider>
  )
}

/**
 * What connect auto-configured, from real stored data only: connection
 * status/health, the last webhook-registration outcome
 * (`settings.webhookEnsure`), auto-sync and last sync. Nothing invented —
 * unreported webhooks say so.
 */
function SecT({ children }: { children: React.ReactNode }) {
  return <div className="mb-1.5 mt-3.5 text-xs font-extrabold uppercase tracking-[0.06em] text-muted-foreground first:mt-0">{children}</div>
}
function Kv({ k, v }: { k: string; v: React.ReactNode }) {
  return <div className="flex justify-between gap-3 border-b py-1.5 text-[13px] last:border-0">
    <span className="shrink-0 font-semibold text-muted-foreground">{k}</span>
    <span className="min-w-0 break-words text-right font-bold">{v}</span></div>
}
function StoreOverviewSections({ store, health, compact = false }: { store: StoreResponse; health?: any; compact?: boolean }) {
  const hooks = webhookEnsureOf(store.settings)
  const check = (ok: boolean, title: string, subText: string) => (
    <div className="flex items-start gap-2.5 py-[7px]">
      <span className={`mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${ok ? 'bg-emerald-500/15 text-emerald-600' : 'bg-amber-500/15 text-amber-600'}`}>
        {ok ? <Check className="h-3 w-3" /> : <AlertTriangle className="h-3 w-3" />}</span>
      <span className="min-w-0"><span className="block text-[13px] font-bold">{title}</span>
      <span className="block break-words text-xs text-muted-foreground">{subText}</span></span>
    </div>)
  return <div className="min-w-0">
    {!compact && <>
      <SecT>Connection</SecT>
      <Kv k="Last health check" v={fmtDateTime(store.lastHealthCheckAt)} />
      {health && <Kv k="Probe" v={`${humanize(health.reason ?? health.state)} (${fmtDateTime(health.checkedAt)})`} />}
    </>}
    <SecT>Auto-configured</SecT>
    {!compact && check(store.status === 'CONNECTED', 'API access', store.status === 'CONNECTED' ? 'Connected with stored credentials' : `Status: ${humanize(store.status)}`)}
    {check(!!hooks && hooks.status === 'ok', 'Webhooks',
      hooks ? (hooks.status === 'ok' ? `${hooks.topics.length} active` : `Failed${hooks.error ? ` — ${cleanChannelText(hooks.error)}` : ''}`)
        : 'Not reported yet — run Test connection')}
    {!!hooks?.topics.length && <div className="mb-0.5 ml-[29px] mt-1 flex min-w-0 flex-wrap gap-[5px]">
      {hooks.topics.map(topic => <span key={topic} className="max-w-full break-all rounded-[2px] border bg-muted/50 px-[7px] py-0.5 font-mono text-[11px] font-bold text-muted-foreground">{topic}</span>)}
    </div>}
    {!compact && check(store.autoSyncEnabled, 'Auto-sync', store.autoSyncEnabled ? 'On' : 'Off')}
    {!!store.capabilities && <><SecT>Capabilities</SecT><CapabilityNotice capabilities={store.capabilities} /></>}
  </div>
}
export function ChannelStoreDetail({ embeddedId, onClose }: { embeddedId?: string; onClose?: () => void } = {}) {
  const params = useParams({ strict: false }) as { id: string }
  const id = embeddedId ?? params.id
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // One-time post-connect offer (§1.2): the connect wizard lands here with
  // ?justConnected=1; the Products tab opens with the import callout.
  const search = useSearch({ strict: false }) as { justConnected?: unknown }
  const justConnected = !embeddedId && search.justConnected != null
  const [tab, setTab] = useState<(typeof TABS)[number]>(justConnected ? 'Products' : 'Overview')
  const [rotateOpen, setRotateOpen] = useState(false)
  const [dialogMode, setDialogMode] = useState<'reconnect'|'rotate'>('reconnect')
  const [disconnectOpen, setDisconnectOpen] = useState(false)
  const [logoPicker, setLogoPicker] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const { data: store, isLoading } = useStoreDetail(id)
  const { data: health } = useStoreHealth(id)

  const dismissCallout = () => {
    navigate({ to: '/op/channels/stores/$id', params: { id }, search: {}, replace: true })
  }

  async function handleProbe() {
    try {
      const result = await storesApi.testConnection(id)
      toast.success(result.authenticated ? 'Connection verified' : 'Probe recorded — not authenticated')
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.detail(id) })
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.health(id) })
    } catch (e: unknown) {
      toast.error((e as { response?: { data?: { message?: string } } })?.response?.data?.message ?? 'Probe failed')
    }
  }

  return (
    <ChannelsBrandScope>
      <StoreReconnectDialog mode={dialogMode}
        store={rotateOpen && store ? store : null}
        onClose={() => setRotateOpen(false)}
      />
      {store && <ConfirmDialog open={disconnectOpen} onOpenChange={setDisconnectOpen} destructive
        title={`Disconnect ${store.name}?`} desc={`${store.domainNormalised ?? store.name} will stop syncing. Identity, mappings, orders and history are retained for reconnect.`}
        confirmText="Disconnect" handleConfirm={() => storesApi.disconnect(id).then(() => { toast.success(`${store.name} disconnected`); setDisconnectOpen(false); queryClient.invalidateQueries({queryKey:STORES_KEYS.all}); onClose?.() }).catch(handleServerError)} />}
      {!embeddedId && (<Header fixed>
        <h1 className="font-semibold">{store?.name ?? 'Store'}</h1>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>)}
      {embeddedId ? (
        <div className="flex h-full min-h-0 max-md:flex-col">
          {isLoading && <EcoMateLoader size="md" />}
          {store && (<>
            <aside className="w-[288px] shrink-0 overflow-y-auto border-r bg-muted/30 p-[18px] max-md:w-full max-md:border-b max-md:border-r-0">
              <div className="flex items-start gap-[11px]">
                {store.logoUrl
                  ? <SafeImage src={mediaUrl(store.logoUrl)} alt="" className="h-[46px] w-[46px] shrink-0 rounded-[4px] object-cover" />
                  : <span className="flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-[4px] bg-primary text-lg font-extrabold text-primary-foreground">{store.name.slice(0,1).toUpperCase()}</span>}
                <div className="min-w-0 flex-1">
                  <div className="min-w-0 break-words text-[17px] font-extrabold leading-tight">{store.name}</div>
                  <div className="mt-0.5 min-w-0 truncate text-[12.5px] leading-snug text-muted-foreground" title={store.domainNormalised ?? undefined}>{store.domainNormalised ?? '—'}</div>
                </div>
                {store.domainNormalised && <a href={`https://${store.domainNormalised}`} target="_blank" rel="noreferrer" title="Visit store"
                  className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[4px] border text-muted-foreground hover:text-primary-ink">
                  <ExternalLink className="h-3.5 w-3.5" /></a>}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <Pill tone={store.status === 'CONNECTED' && store.autoSyncEnabled && store.healthState === 'HEALTHY' && !(store.openIssues ?? 0) && !isStoreSyncStale(store) ? 'g'
                  : store.status === 'PENDING' || (store.status === 'CONNECTED' && (!store.autoSyncEnabled || (store.openIssues ?? 0) > 0 || store.healthState === 'ATTENTION_REQUIRED' || isStoreSyncStale(store))) ? 'a' : 'r'}>
                  {store.status === 'PENDING' ? 'Pending'
                    : store.status === 'CONNECTED' && !store.autoSyncEnabled ? 'Sync off'
                    : store.status === 'CONNECTED' && ((store.openIssues ?? 0) > 0 || store.healthState === 'ATTENTION_REQUIRED' || isStoreSyncStale(store)) ? 'Needs attention'
                    : store.status === 'CONNECTED' ? 'Connected' : humanize(store.status)}
                </Pill>
                <span className="flex-1" />
                <button className="h-8 rounded-[4px] border bg-background px-2.5 text-xs font-bold hover:border-primary-ink hover:text-primary-ink" onClick={() => setLogoPicker(true)}>
                  {store.logoUrl ? 'Change logo' : 'Add logo'}</button>
                {!!store.logoUrl && <button className="h-8 rounded-[4px] border bg-background px-2.5 text-xs font-bold text-destructive hover:border-destructive"
                  onClick={() => storesApi.update(id, { logoUrl: '' }).then(() => queryClient.invalidateQueries({ queryKey: STORES_KEYS.all }))}>Remove</button>}
              </div>
              <MediaPicker open={logoPicker} onOpenChange={setLogoPicker} multiple={false}
                selected={store.logoUrl ? [store.logoUrl] : []}
                onSelect={m => { setLogoPicker(false); storesApi.update(id, { logoUrl: m[0] ?? '' })
                  .then(() => { queryClient.invalidateQueries({ queryKey: STORES_KEYS.all }); queryClient.invalidateQueries({ queryKey: STORES_KEYS.detail(id) }) }) }} />
              <div className="mt-3 grid grid-cols-2 gap-1.5">
                <div className="rounded-[4px] border bg-background px-2.5 py-2"><div className="text-base font-extrabold leading-tight">{store.openIssues ?? 0}</div><div className="text-[11px] font-semibold text-muted-foreground">Open issues</div></div>
                <div className="rounded-[4px] border bg-background px-2.5 py-2"><div className="min-w-0 break-words text-base font-extrabold leading-tight" title={humanize(store.healthState)}>{(store.openIssues ?? 0) > 0 || isStoreSyncStale(store) ? 'Needs attention' : humanize(store.healthState)}</div><div className="text-[11px] font-semibold text-muted-foreground">Health</div></div>
                <div className="col-span-2 rounded-[4px] border bg-background px-2.5 py-2"><div className="min-w-0 break-words text-sm font-extrabold leading-tight">{fmtDateTime(store.lastSyncAt)}</div><div className="text-[11px] font-semibold text-muted-foreground">Last sync</div></div>
              </div>
              <div className="mt-2.5 rounded-[4px] border bg-background px-2.5 py-1">
                {[['Platform', store.kind==='WOOCOMMERCE'?'WooCommerce':store.kind==='SHOPIFY'?'Shopify':'Custom'], ['Provider id', store.providerStoreId ?? '—'],
                  ['Plugin', store.pluginVersion ?? 'not reported']].map(([k, v]) =>
                  <div key={k} className="flex items-baseline justify-between gap-3 border-b py-1.5 text-[12.5px] last:border-0">
                    <span className="shrink-0 font-semibold text-muted-foreground">{k}</span>
                    <span className="min-w-0 break-all text-right font-bold leading-snug" title={String(v)}>{v}</span></div>)}
              </div>
              {!!store.lastError && <div className="mt-3 rounded-[4px] bg-destructive/10 px-[11px] py-[9px] text-[12.5px] leading-relaxed">
                <b>Last error</b><br /><span className="break-words">{cleanChannelText(store.lastError)}</span></div>}
              <div className="mt-3.5 flex flex-col gap-1.5">
                {store.status === 'DISCONNECTED'
                  ? <Button size="sm" className="h-9 w-full rounded-[4px]" onClick={() => {setDialogMode('reconnect');setRotateOpen(true)}}>Reconnect</Button>
                  : <Button size="sm" className="h-9 w-full rounded-[4px]" onClick={() => setTab('Sync')}>Sync now</Button>}
                <Button size="sm" variant="outline" className="h-9 w-full rounded-[4px]" onClick={handleProbe}>Test connection</Button>
                {store.status !== 'DISCONNECTED' && <Button size="sm" variant="outline" className="h-9 w-full rounded-[4px]" onClick={() => {setDialogMode('reconnect');setRotateOpen(true)}}>Reconnect</Button>}
                <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
                  <DropdownMenuTrigger asChild><Button size="sm" variant="ghost" className="h-9 w-full rounded-[4px]" aria-expanded={moreOpen}>{moreOpen ? <Minus className="mr-1 h-4 w-4" /> : <Plus className="mr-1 h-4 w-4" />}More actions</Button></DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="start" sideOffset={6} collisionPadding={12} className="w-[min(20rem,calc(100vw-24px))] max-w-[calc(100vw-24px)] rounded-[4px]">
                    <ImportProductsButton storeId={id} store={store} inMenu />
                    <DropdownMenuItem className="min-w-0 whitespace-normal break-words" onSelect={() => {setDialogMode('rotate');setRotateOpen(true)}}>Rotate credentials</DropdownMenuItem>
                    {store.status !== 'DISCONNECTED' && <DropdownMenuItem className="min-w-0 whitespace-normal break-words text-destructive" onSelect={() => setDisconnectOpen(true)}>Disconnect store</DropdownMenuItem>}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </aside>
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex items-center gap-1.5 border-b pl-3.5 pr-2.5">
                <nav className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto">
                  {TABS.map(tabName => <button key={tabName} onClick={() => setTab(tabName)}
                    className={`h-[42px] whitespace-nowrap border-b-2 px-3.5 text-[13.5px] font-bold ${tab === tabName ? 'border-primary-ink text-primary-ink' : 'border-transparent text-muted-foreground'}`}>{tabName}</button>)}
                </nav>
                {onClose && <button aria-label="Close store window" onClick={onClose}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] border text-muted-foreground hover:border-primary-ink hover:text-primary-ink"><X className="h-4 w-4" /></button>}
              </div>
              <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4">
                {justConnected && store.kind === 'WOOCOMMERCE' && (
                  <div className="mb-3 flex flex-wrap items-center gap-2 rounded-[4px] border p-3 text-sm">
                    <span>Store connected. This store has products on WooCommerce that aren&apos;t in EcoMate yet.</span>
                    <ImportProductsButton storeId={id} store={store} />
                    <Button size="sm" variant="ghost" className="rounded-[4px]" onClick={dismissCallout}>Dismiss</Button>
                  </div>)}
                {tab === 'Overview' && <StoreOverviewSections store={store} health={health} compact />}
                {tab === 'Products' && <StoreProductsTab storeId={id} store={store} />}
                {tab === 'Orders' && <StoreOrdersTab storeId={id} />}
                {tab === 'Sync' && <StoreSyncTab storeId={id} store={store} />}
                {tab === 'Activity' && <StoreActivityTab storeId={id} storeName={store.name} />}
              </div>
            </div>
          </>)}
        </div>
      ) : (
      <Main>
        {isLoading && <EcoMateLoader size="md" />}
        {store && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {TABS.map((t) => (
                <Button key={t} variant={tab === t ? 'default' : 'ghost'} size="sm" className="rounded-[4px]" onClick={() => setTab(t)}>{t}</Button>
              ))}
            </div>
            {tab === 'Overview' && <StoreOverviewSections store={store} health={health} />}
            {tab === 'Products' && <StoreProductsTab storeId={id} store={store} />}
            {tab === 'Orders' && <StoreOrdersTab storeId={id} />}
            {tab === 'Sync' && <StoreSyncTab storeId={id} store={store} />}
            {tab === 'Activity' && <StoreActivityTab storeId={id} storeName={store.name} />}
          </div>
        )}
      </Main>)}
    </ChannelsBrandScope>
  )
}

// ─── Products: assigned-products table for this store ───────────────────────
// Server paginates products; per-row availability resolves through the
// verified GET /products/:id/store-availability contract (one row of that
// matrix belongs to this store). The per-row Push action opens the shared
// push dialog (POST /stores/:id/sync-product, auto-assigns — D-2) with this
// store pre-selected; History is the verified product-history Sheet
// (mapping + field states + recent sync items) plus a link to the product.
// Global-only NATIVE rows resolve through the same matrix (BR-20).

interface ProductAvailabilityCell {
  effective: boolean
  source: string
  globalActive: boolean
  loading: boolean
}

const cleanMsg = (v?: string | null) => {
  if (!v) return '—'
  const override = v.match(/^override:(\w+)\s+actor=(\S+)(?:\s+prevExternal=.*)?$/)
  if (override) {
    const action = override[1] === 'reset' ? 'EcoMate value restored' : override[1] === 'keep' ? 'External value kept' : humanize(override[1])
    const actor = override[2] === 'unknown' || isUuidLike(override[2]) ? 'System' : override[2]
    return `${action} by ${actor}`
  }
  return cleanChannelText(v)
    .replace(/\bactor=(?:unknown|[0-9a-f-]{36})\b/gi, 'by System')
    .replace(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g, (code) => humanize(code))
}
function SyncChips({ value, onChange, counts, labels }: { value: string; onChange: (v: string) => void;
  counts: { synced: number; failed: number; pending: number; all?: number }; labels?: Record<string,string> }) {
  // `all` is the population the table below lists (every order for this
  // store). Deriving it from the sync counters made the "Orders in EcoMate"
  // chip disagree with the table total in the same tab whenever an order did
  // not come from the store platform — the reported order-count mismatch.
  const total = counts.all ?? (labels ? counts.synced : counts.synced + counts.failed + counts.pending)
  return <div className="flex flex-wrap gap-1.5">{[['all',labels?.all??'All',total],['synced',labels?.synced??'Synced',counts.synced],
    ['failed',labels?.failed??'Failed',counts.failed],['pending',labels?.pending??'Pending',counts.pending]].map(([id,label,n]) =>
    <Button key={id as string} size="sm" variant={value === id ? 'default' : 'outline'}
      className="h-9 rounded-[4px] px-3" onClick={() => onChange(id as string)}>{label}
      <span className="ml-1 rounded-full bg-muted px-1.5 text-[11px] font-extrabold text-foreground">{n}</span></Button>)}</div>
}
function BulkBar({ count, failed, onPush, onRetry, onClear, busy }: any) {
  if (!count) return null
  return <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-primary-ink/40 bg-primary/10 px-3 py-2 text-sm">
    <span className="font-semibold">{count} selected</span><span className="flex-1" />
    {onPush && <Button size="sm" className="h-8 rounded-[4px]" disabled={busy} onClick={onPush}>Push selected</Button>}
    {!!failed && onRetry && <Button size="sm" variant="outline" className="h-8 rounded-[4px]" disabled={busy} onClick={onRetry}>Retry failed ({failed})</Button>}
    <Button size="sm" variant="ghost" className="h-8 rounded-[4px]" onClick={onClear}>Clear</Button></div>
}
function SkeletonRows() {
  return <div className="space-y-2" aria-label="Loading">{[0,1,2,3,4].map(i =>
    <div key={i} className="h-[44px] animate-pulse rounded-[4px] bg-muted/60" />)}</div>
}

function StoreProductsTab({ storeId, store }: { storeId: string; store: StoreResponse }) {
  const brandStyle = useChannelBrandStyle()
  const queryClient = useQueryClient()
  void queryClient
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(10)
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [historyProduct, setHistoryProduct] = useState<ProductResponse | null>(null)
  const [pushProduct, setPushProduct] = useState<ProductResponse | null>(null)
  const [sel, setSel] = useState<Record<string, boolean>>({})
  const [chip, setChip] = useState('all'); const [sort, setSort] = useState('name'); const [bulkBusy, setBulkBusy] = useState(false)
  const { data: syncStates } = useQuery({ queryKey: ['store-sync-states', storeId],
    queryFn: () => storesApi.syncStates(storeId) })
  const [assignOpen, setAssignOpen] = useState(false)
  const [assignSel, setAssignSel] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const t = setTimeout(() => { setDebounced(search); setPage(1) }, 350)
    return () => clearTimeout(t)
  }, [search])

  // Server-side sync-state filter/search/sort/pagination: chip counts and
  // page totals come from the same query as the rows, so they agree.
  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['store-products', storeId, page, perPage, debounced, chip, sort],
    queryFn: () => storesApi.storeProducts(storeId, {
      syncState: chip, search: debounced || undefined, page, perPage, sort }),
    placeholderData: keepPreviousData,
  })
  const products = useMemo(() => data?.data ?? [], [data])
  const visibleProducts = products
  const counts = data?.counts ?? { synced: 0, failed: 0, pending: 0 }
  const total = data?.meta?.total ?? 0
  const totalPages = data?.meta?.totalPages ?? 1

  // Assign picker: separate ERP catalog query (not the store list).
  const [assignPage, setAssignPage] = useState(1)
  const [assignSearch, setAssignSearch] = useState('')
  const { data: catalogData } = useQuery({
    queryKey: ['products', 'assign-catalog', assignPage, assignSearch],
    queryFn: () => productsApi
      .list({ page: assignPage, perPage: 10, search: assignSearch || undefined, status: 'active' })
      .then((r) => r.data),
    enabled: assignOpen,
    placeholderData: keepPreviousData,
  })
  const catalogProducts = useMemo(() => catalogData?.data ?? [], [catalogData])
  const catalogTotal = catalogData?.meta?.total ?? 0
  const catalogTotalPages = catalogData?.meta?.totalPages ?? 1

  // One verified availability matrix per visible product; the cell for this
  // store is extracted below. Bounded by the page size (≤50).
  const availabilityTargets = useMemo(() => {
    const seen = new Set(products.map((p) => p.id))
    return [...products, ...catalogProducts.filter((p) => !seen.has(p.id))]
  }, [products, catalogProducts])
  const availabilityQueries = useQueries({
    queries: availabilityTargets.map((p) => ({
      queryKey: ['distribution', 'availability', p.id] as const,
      queryFn: () => distributionApi.getAvailability(p.id),
      staleTime: 30_000,
    })),
  })

  const cellByProduct = useMemo(() => {
    const map = new Map<string, ProductAvailabilityCell>()
    availabilityTargets.forEach((p, i) => {
      const q = availabilityQueries[i]
      const row = q?.data?.stores?.find((s) => s.storeId === storeId)
      map.set(p.id, {
        effective: row?.effective ?? false,
        source: row ? availabilitySourceLabel(row) : '—',
        globalActive: q?.data?.globalActive ?? (p.status !== 'draft' && p.isActive),
        loading: !!q?.isLoading,
      })
    })
    return map
  }, [availabilityTargets, availabilityQueries, storeId])

  const columns = useMemo<ColumnDef<AdminTableFeatures, StoreProductRow>[]>(() => [
    { id: 'select', header: () => <input type="checkbox" className="h-4 w-4" aria-label="Select all"
        checked={visibleProducts.length > 0 && visibleProducts.every(pr => sel[pr.id])}
        onChange={e => setSel(Object.fromEntries(visibleProducts.map(pr => [pr.id, e.target.checked])))} />,
      cell: ({ row }) => <input type="checkbox" className="h-4 w-4" aria-label={`Select ${row.original.name}`}
        checked={!!sel[row.original.id]}
        onChange={e => setSel({ ...sel, [row.original.id]: e.target.checked })} /> },
    {
      accessorKey: 'name',
      header: 'Product',
      cell: ({ row }) => (
        <Link
          to="/op/products/$id"
          params={{ id: row.original.id }}
          className="block whitespace-normal break-words font-medium underline-offset-4 hover:underline"
          title={row.original.name}
        >
          {row.original.name}
        </Link>
      ),
    },
    {
      accessorKey: 'sku',
      header: 'SKU',
      cell: ({ row }) => (
        <span title={row.original.sku ?? undefined} className="block min-w-0 break-all font-mono text-xs leading-snug text-muted-foreground">{row.original.sku ?? '—'}</span>
      ),
    },
    {
      id: 'global',
      header: 'Global',
      cell: ({ row }) => {
        const cell = cellByProduct.get(row.original.id)
        if (cell?.loading) return <span className="text-xs text-muted-foreground">…</span>
        return cell?.globalActive
          ? <Badge className="rounded-[2px]" variant="success" asChild={false}>Active</Badge>
          : <Badge className="rounded-[2px]" variant="secondary">Off</Badge>
      },
    },
    {
      id: 'availability',
      header: 'On this store',
      cell: ({ row }) => {
        const cell = cellByProduct.get(row.original.id)
        if (cell?.loading) return <span className="text-xs text-muted-foreground">Loading…</span>
        return (
          <div className="flex min-w-0 flex-col items-start gap-1 [&>*]:max-w-full">
            {cell?.effective
              ? <Badge className="rounded-[2px]" variant="success">Available</Badge>
              : <Badge className="rounded-[2px]" variant="secondary">Off</Badge>}
            <span className="min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">{cell?.source ?? '—'}</span>
          </div>
        )
      },
    },
    { id: 'syncState', header: 'Sync',
      cell: ({ row }) => { const state = row.original.syncState
        return <span className="block min-w-0 [&>span]:max-w-full"><Pill tone={state === 'synced' ? 'g' : state === 'failed' ? 'r' : 'a'}>
          {state[0].toUpperCase() + state.slice(1)}</Pill>
          {row.original.reason && <span className="mt-0.5 block whitespace-normal break-words text-[11px] font-semibold leading-snug text-destructive">{cleanMsg(row.original.reason)}{(row.original as any).occurrences > 1 ? ` · ×${(row.original as any).occurrences}` : ''}</span>}</span> } },
    {
      id: 'actions',
      header: () => <div className="text-right">Actions</div>,
      cell: ({ row }) => (
        <div className="flex min-w-0 flex-wrap justify-end gap-1.5">
          {store.kind !== 'NATIVE' && (
            <Button className="rounded-[4px]" size="sm" variant="outline" onClick={() => setPushProduct(row.original as unknown as ProductResponse)}>
              <Send className="mr-1 h-3 w-3" /> Push
            </Button>
          )}
          <Button className="rounded-[4px]" size="sm" variant="outline" onClick={() => setHistoryProduct(row.original as unknown as ProductResponse)}>
            <History className="mr-1 h-3 w-3" /> History
          </Button>
          <Link to="/op/products/$id" params={{ id: row.original.id }}>
            <Button className="rounded-[4px]" size="sm" variant="outline">Open</Button>
          </Link>
        </div>
      ),
    },
  ], [cellByProduct, store.kind, sel, visibleProducts])

  const table = useTable({
    features: adminTableFeatures,
    data: visibleProducts,
    columns,
    // Server-backed facet: products paginate on the server (?page&?perPage);
    // the table renders exactly the server page.
    manualPagination: true,
    pageCount: totalPages,
    state: { pagination: { pageIndex: page - 1, pageSize: perPage } },
    onPaginationChange: (updater) => {
      const next = typeof updater === 'function'
        ? updater({ pageIndex: page - 1, pageSize: perPage })
        : updater
      setPage(next.pageIndex + 1)
      setPerPage(next.pageSize)
    },
  })

  return (
    <>
      <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-5">
          <div className="min-w-0">
            <CardTitle className="text-base">Products on this store</CardTitle>
            <CardDescription>Sync state per assigned product</CardDescription>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button size="sm" className="h-8 shrink-0 whitespace-nowrap rounded-[4px]" onClick={() => setAssignOpen(true)}>Assign products</Button>
            <Input type="search" name="store-products-search" autoComplete="off" placeholder="Search products…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 w-44 min-w-0 rounded-[4px]"
            />
          </div>
        </CardHeader>
        <CardContent className="min-w-0 max-w-full space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <SyncChips value={chip} onChange={(v) => { setChip(v); setPage(1) }}
              counts={counts} />
            <span className="flex-1" />
            <div className="w-40"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" value={sort} onChange={(v) => { setSort(v); setPage(1) }} options={[
              { id: 'name', label: 'Name A–Z' }, { id: 'sku', label: 'SKU A–Z' }]} /></div>
          </div>
          <BulkBar count={Object.values(sel).filter(Boolean).length} busy={bulkBusy}
            failed={Object.keys(sel).filter(id => sel[id] && syncStates?.states[id]?.state === 'failed').length}
            onClear={() => setSel({})}
            onPush={async () => { const ids = Object.keys(sel).filter(id => sel[id]); setBulkBusy(true)
              try { for (const pid of ids) await storesApi.syncProduct(storeId, pid)
                toast.success(`Push started for ${ids.length} product${ids.length > 1 ? 's' : ''}`); setSel({})
                queryClient.invalidateQueries({ queryKey: ['store-products', storeId] })
              } catch (e: any) { toast.error(e?.response?.data?.message ?? 'Bulk push failed') }
              finally { setBulkBusy(false) } }}
            onRetry={async () => { const ids = Object.keys(sel).filter(id => sel[id] && syncStates?.states[id]?.state === 'failed')
              setBulkBusy(true)
              try { for (const pid of ids) await storesApi.syncProduct(storeId, pid)
                toast.success(`Retry started for ${ids.length} failed product${ids.length > 1 ? 's' : ''}`); setSel({})
                queryClient.invalidateQueries({ queryKey: ['store-products', storeId] })
              } catch (e: any) { toast.error(e?.response?.data?.message ?? 'Retry failed') }
              finally { setBulkBusy(false) } }} />
          {isLoading ? <SkeletonRows /> : (
            <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
              <colgroup><col style={{ width: 32 }} /><col style={{ width: 156 }} /><col style={{ width: 84 }} />
                <col style={{ width: 64 }} /><col style={{ width: 92 }} />
                <col style={{ width: 108 }} /><col style={{ width: 184 }} /></colgroup>
              <TableHeader>
                {table.getHeaderGroups().map((hg) => (
                  <TableRow key={hg.id}>
                    {hg.headers.map((h) => (
                      <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.length ? (
                  table.getRowModel().rows.map((r) => (
                    <TableRow key={r.id}>
                      {r.getVisibleCells().map((c) => (
                        <TableCell key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                      No products match this view.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Button className="rounded-[4px]" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              Prev
            </Button>
            <span>Page {page} of {totalPages}{isFetching ? ' · refreshing…' : ''}</span>
            <Button className="rounded-[4px]" size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
              Next
            </Button>
            <div className="w-32 shrink-0"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none"
              options={[
                { id: '10', label: '10 / page' },
                { id: '25', label: '25 / page' },
                { id: '50', label: '50 / page' },
              ]}
              value={String(perPage)}
              onChange={(v) => { setPerPage(Number(v) || 10); setPage(1) }}
              placeholder="Rows per page"
            /></div>
          </div>
        </CardContent>
      </Card>

      <Sheet open={historyProduct !== null} onOpenChange={(v) => { if (!v) setHistoryProduct(null) }}>
        <SheetContent style={brandStyle} className="w-full sm:max-w-xl rounded-none">
          <SheetHeader>
            <SheetTitle>Sync history — {historyProduct?.name ?? ''}</SheetTitle>
            <SheetDescription>Mapping and recent sync activity.</SheetDescription>
          </SheetHeader>
          {historyProduct && <ProductHistoryBody storeId={storeId} productId={historyProduct.id} />}
        </SheetContent>
      </Sheet>

      <Dialog open={assignOpen} onOpenChange={setAssignOpen}>
        <DialogContent showCloseButton={false} style={brandStyle} className="flex max-h-[90dvh] max-w-[720px] flex-col rounded-[4px]">
          <DialogHeader><DialogTitle>Assign products</DialogTitle></DialogHeader>
          <Input type="search" name="assign-products-search" autoComplete="off" placeholder="Search name or SKU…" value={assignSearch} onChange={(e) => { setAssignSearch(e.target.value); setAssignPage(1) }} className="h-9 rounded-[4px]" />
          <div className="min-h-0 flex-1 overflow-y-auto">
            {catalogProducts.map(prod => { const cell = cellByProduct.get(prod.id); const already = !!cell?.effective; return (
              <label key={prod.id} className={`flex min-h-[44px] items-center gap-2.5 border-b px-2 py-2 text-sm last:border-0 ${already ? 'opacity-50' : ''}`}>
                <input type="checkbox" className="h-4 w-4 shrink-0" disabled={already}
                  checked={already || !!assignSel[prod.id]}
                  onChange={e => setAssignSel({ ...assignSel, [prod.id]: e.target.checked })} />
                <span className="min-w-0 flex-1"><span className="block truncate font-semibold">{prod.name}</span>
                  <span className="block text-xs text-muted-foreground">{prod.sku ?? '—'}</span></span>
                {already ? <Pill tone="g">Assigned</Pill> : <Pill tone="n">Not assigned</Pill>}
              </label>) })}
            {!catalogProducts.length && <p className="p-4 text-sm text-muted-foreground">No products match.</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <span className="min-w-40 flex-1 text-xs text-muted-foreground">Page {assignPage} of {catalogTotalPages} · {catalogTotal} products</span>
            <Button size="sm" variant="outline" className="h-8 rounded-[4px]" disabled={assignPage <= 1} onClick={() => setAssignPage(assignPage - 1)}>Prev</Button>
            <Button size="sm" variant="outline" className="h-8 rounded-[4px]" disabled={assignPage >= catalogTotalPages} onClick={() => setAssignPage(assignPage + 1)}>Next</Button>
            <Button size="sm" variant="outline" className="h-9 rounded-[4px]" onClick={() => setAssignOpen(false)}>Cancel</Button>
            <Button size="sm" className="h-9 rounded-[4px]" disabled={!Object.values(assignSel).some(Boolean)}
              onClick={async () => {
                const ids = Object.keys(assignSel).filter(k => assignSel[k])
                try { for (const pid of ids) await distributionApi.setAvailability(pid, storeId, true)
                  toast.success(`${ids.length} product${ids.length > 1 ? 's' : ''} assigned`)
                  setAssignSel({}); setAssignOpen(false)
                  queryClient.invalidateQueries({ queryKey: ['distribution', 'availability'] })
                  queryClient.invalidateQueries({ queryKey: ['store-products', storeId] })
                  queryClient.invalidateQueries({ queryKey: ['store-sync-states', storeId] })
                } catch (e: any) { toast.error(e?.response?.data?.message ?? 'Assign failed') }
              }}>Assign selected</Button>
          </div>
        </DialogContent>
      </Dialog>
      <PushToStoreDialog
        product={pushProduct}
        open={pushProduct !== null}
        onOpenChange={(v) => { if (!v) setPushProduct(null) }}
        preselectedStoreId={storeId}
      />
    </>
  )
}

function ProductHistoryBody({ storeId, productId }: { storeId: string; productId: string }) {
  const { data, isLoading } = useProductHistory(storeId, productId)
  if (isLoading) return <p className="pt-4 text-sm text-muted-foreground">Loading history…</p>
  const payload = (data ?? {}) as {
    mapping?: { externalId?: string | null; externalUrl?: string | null } | null
    states?: { field: string; ownership: string; evidence?: string | null; lastPushedAt?: string | null }[]
    items?: { id: string; status: string; objectType: string; field?: string | null; reason?: string | null; createdAt: string }[]
  }
  return (
    <div className="space-y-3 pt-4 text-sm">
      <div>
        <span className="font-medium">Store product ID: </span>
        <span className="font-mono text-xs">{payload.mapping?.externalId ?? '—'}</span>
      </div>
      {payload.mapping?.externalUrl && (
        <div className="break-all text-xs text-muted-foreground">{payload.mapping.externalUrl}</div>
      )}
      <div>
        <div className="mb-1 font-medium">Fields ({(payload.states ?? []).length})</div>
        {(payload.states ?? []).length === 0 && <p className="text-muted-foreground">No field states recorded.</p>}
        {(payload.states ?? []).slice(0, 50).map((s, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2 border-b py-1 last:border-0">
            <Badge className="rounded-[2px]" variant="outline">{humanize(s.ownership)}</Badge>
            <span className="text-xs">{humanize(s.field)}</span>
            <span className="text-xs text-muted-foreground">
              {s.evidence ? humanize(s.evidence) : 'Evidence not recorded'}{s.lastPushedAt ? ` · pushed ${fmtDateTime(s.lastPushedAt)}` : ''}
            </span>
          </div>
        ))}
      </div>
      <div>
        <div className="mb-1 font-medium">Recent sync items ({(payload.items ?? []).length})</div>
        {(payload.items ?? []).length === 0 && <p className="text-muted-foreground">No sync items for this product on this store.</p>}
        {(payload.items ?? []).slice(0, 50).map((item) => (
          <details key={item.id} className="border-b py-1 text-sm last:border-0">
            <summary className="cursor-pointer">
              <Badge variant="outline" className="mr-2 rounded-[2px]">{humanize(item.status)}</Badge>
              {humanize(item.objectType)}{item.field ? ` · ${humanize(item.field)}` : ''} · {fmtDateTime(item.createdAt)}
            </summary>
            <p className="mt-1 min-w-0 break-words text-muted-foreground">{cleanMsg(item.reason)}</p>
          </details>
        ))}
      </div>
    </div>
  )
}

// ─── Orders: this store's orders (server filter storeId) ────────────────────

function StoreOrdersTab({ storeId }: { storeId: string }) {
  const queryClient = useQueryClient()
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(10)
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [syncing, setSyncing] = useState(false)
  const [sel, setSel] = useState<Record<string, boolean>>({})
  const [chip, setChip] = useState('all'); const [sort, setSort] = useState('newest')
  const { data: syncStates } = useQuery({ queryKey: ['store-sync-states', storeId],
    queryFn: () => storesApi.syncStates(storeId) })

  useEffect(() => {
    const t = setTimeout(() => { setDebounced(search); setPage(1) }, 350)
    return () => clearTimeout(t)
  }, [search])

  const { data: statuses } = useQuery({
    queryKey: ['order-statuses'],
    queryFn: () => apiClient.get('/order-statuses').then((r) => r.data as { id: string; name: string }[]),
  })
  const statusOptions = useMemo(() => [
    { id: 'all', label: 'All statuses' },
    ...visibleStatuses(statuses).map((s) => ({ id: s.id, label: s.name })),
  ], [statuses])

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['orders', 'store', storeId, page, perPage, debounced, statusFilter],
    queryFn: () =>
      ordersApi
        .list({
          page,
          perPage,
          search: debounced || undefined,
          statusId: statusFilter !== 'all' ? statusFilter : undefined,
          storeId,
        })
        .then((r) => r.data),
    placeholderData: keepPreviousData,
  })

  const orders = useMemo(() => (data?.data ?? []) as OrderResponse[], [data])
  // Failed/Pending chips: real failed-delivery / pending-attempt rows.
  const syncChip = chip === 'failed' || chip === 'pending' ? chip : null
  const { data: syncRowsData, isLoading: syncRowsLoading } = useQuery({
    queryKey: ['order-sync-rows', storeId, syncChip, page, perPage, debounced],
    queryFn: () => storesApi.orderSyncRows(storeId, {
      state: syncChip as 'failed' | 'pending', search: debounced || undefined, page, perPage }),
    enabled: !!syncChip,
    placeholderData: keepPreviousData,
  })
  const syncRows = syncRowsData?.data ?? []
  const [retryingId, setRetryingId] = useState<string | null>(null)
  async function retrySyncRow(row: OrderSyncRow) {
    setRetryingId(row.id)
    try {
      if (row.kind === 'failed') await syncApi.replayWebhookFailure(storeId, row.id)
      else await syncApi.retryAttempt(row.id)
      toast.success('Retry started')
      queryClient.invalidateQueries({ queryKey: ['order-sync-rows', storeId] })
      queryClient.invalidateQueries({ queryKey: ['store-sync-states', storeId] })
    } catch (e: any) { toast.error(e?.response?.data?.message ?? 'Retry failed') }
    finally { setRetryingId(null) }
  }
  const visibleOrders = useMemo(() => {
    const rows = chip === 'synced' || chip === 'all' ? [...orders] : []
    return rows.sort((a, b) => sort === 'total' ? Number(b.total) - Number(a.total)
      : sort === 'oldest' ? String(a.createdAt).localeCompare(String(b.createdAt))
      : String(b.createdAt).localeCompare(String(a.createdAt)))
  }, [orders, chip, sort])
  const total = syncChip ? (syncRowsData?.meta?.total ?? 0) : (data?.meta?.total ?? 0)
  const totalPages = syncChip ? (syncRowsData?.meta?.totalPages ?? 1) : (data?.meta?.totalPages ?? 1)

  async function handleSyncOrders() {
    setSyncing(true)
    try {
      const res = await syncApi.reconcileOrders(storeId)
      toast.success(`Order reconcile started (run ${res.runId})`)
      queryClient.invalidateQueries({ queryKey: SYNC_KEYS.runs })
      queryClient.invalidateQueries({ queryKey: SYNC_KEYS.runsByStore(storeId) })
    } catch (e: unknown) {
      handleServerError(e)
    } finally {
      setSyncing(false)
    }
  }

  const columns = useMemo<ColumnDef<AdminTableFeatures, OrderResponse>[]>(() => [
    { id: 'select', header: () => <input type="checkbox" className="h-4 w-4" aria-label="Select all"
        checked={visibleOrders.length > 0 && visibleOrders.every(o => sel[o.id])}
        onChange={e => setSel(Object.fromEntries(visibleOrders.map(o => [o.id, e.target.checked])))} />,
      cell: ({ row }) => <input type="checkbox" className="h-4 w-4" aria-label={`Select ${row.original.displayId}`}
        checked={!!sel[row.original.id]}
        onChange={e => setSel({ ...sel, [row.original.id]: e.target.checked })} /> },
    {
      accessorKey: 'displayId',
      header: 'Order',
      cell: ({ row }) => (
        <div>
          <Link
            to="/op/orders/$id"
            params={{ id: row.original.id }}
            className="font-medium underline-offset-4 hover:underline"
          >
            {row.original.displayId}
          </Link>
          {row.original.externalOrderId && (
            <div className="min-w-0 break-all font-mono text-[11px] leading-snug text-muted-foreground">Store order {row.original.externalOrderId}</div>
          )}
        </div>
      ),
    },
    {
      id: 'customer',
      header: 'Customer',
      cell: ({ row }) => {
        const o = row.original
        const c:any = o.customer
        const name = c?.name || [c?.firstName,c?.lastName].filter(Boolean).join(' ') || (o as any).guestName || (o as any).customerName || 'Not provided by store'
        const phone = c?.phoneNumber || c?.phone || (o as any).guestPhone || ''
        return (
          <div className="min-w-0 whitespace-normal text-sm">
            <div className="min-w-0 break-words font-medium leading-snug">{name}</div>
            {phone && <div className="text-xs text-muted-foreground">{phone}</div>}
          </div>
        )
      },
    },
    {
      accessorKey: 'total',
      header: () => <div className="text-right">Total</div>,
      cell: ({ row }) => <div className="text-right text-sm">৳{Number(row.original.total).toFixed(2)}</div>,
    },
    {
      id: 'status',
      header: 'Status',
      cell: ({ row }) => (
        <Badge className="max-w-full whitespace-normal break-words rounded-[2px] text-left" style={{ backgroundColor: row.original.status?.color || '#6B7280', color: '#fff' }}>
          {row.original.status?.name ?? '—'}
        </Badge>
      ),
    },
    // NO per-order "Sync" column: the ingested-order list has no truthful
    // per-order sync state (syncStates.states is keyed by product), and the
    // old hardcoded green "Synced" pill contradicted the failed-delivery
    // chips/table directly above it (gap-log P1). Real sync signal lives in
    // the Sync chips + the Failed deliveries / Sync pending tables.
    {
      accessorKey: 'createdAt',
      header: 'Placed',
      cell: ({ row }) => (
        <span className="block min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">{fmtDateTime(row.original.createdAt)}</span>
      ),
    },
  ], [sel, visibleOrders])

  const table = useTable({
    features: adminTableFeatures,
    data: visibleOrders,
    columns,
    // Server-backed facet: storeId + page + search filter on the server.
    manualPagination: true,
    pageCount: totalPages,
    state: { pagination: { pageIndex: page - 1, pageSize: perPage } },
    onPaginationChange: (updater) => {
      const next = typeof updater === 'function'
        ? updater({ pageIndex: page - 1, pageSize: perPage })
        : updater
      setPage(next.pageIndex + 1)
      setPerPage(next.pageSize)
    },
  })

  return (
    <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-5">
        <div className="min-w-0">
          <CardTitle className="text-base">Orders from this store</CardTitle>
          <CardDescription>Orders ingested from this store</CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/op/channels/sync-center">
            <Button className="rounded-[4px]" size="sm" variant="ghost">Sync Center</Button>
          </Link>
          <Button className="rounded-[4px]" size="sm" variant="outline" disabled={syncing} onClick={handleSyncOrders}>
            {syncing ? <EcoMateLoader size="sm" className="mr-1" /> : <Play className="mr-1 h-3 w-3" />}
            Sync orders now
          </Button>
        </div>
      </CardHeader>
      <CardContent className="min-w-0 max-w-full space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input type="search" name="store-orders-search" autoComplete="off" placeholder="Search orders…" value={search}
            onChange={(e) => setSearch(e.target.value)} className="h-8 w-44 min-w-0 rounded-[4px]" />
          <SyncChips value={chip} onChange={(v) => { setChip(v); setPage(1); setSel({}) }}
            labels={{all:'Orders in EcoMate',synced:'Ingested',failed:'Failed deliveries',pending:'Sync pending'}}
            counts={{ ...(syncStates?.orderCounts ?? { synced: 0, failed: 0, pending: 0 }),
              // Same number the list below reports (meta.total), so chip and
              // table can never contradict each other.
              ...(data ? { all: data.meta?.total ?? 0 } : {}) }} />
          <div className="w-40"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" value={sort} onChange={setSort} options={[
            { id: 'newest', label: 'Newest first' }, { id: 'oldest', label: 'Oldest first' },
            { id: 'total', label: 'Highest total' }]} /></div>
          <div className="w-44 shrink-0"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none"
            options={statusOptions}
            value={statusFilter}
            onChange={(v) => { setStatusFilter(v || 'all'); setPage(1) }}
            placeholder="Status"
          /></div>
        </div>
        <BulkBar count={Object.values(sel).filter(Boolean).length} busy={syncing || !!retryingId}
          failed={syncChip ? syncRows.filter(r => sel[r.id] && r.retryable).length : 0}
          onClear={() => setSel({})}
          onRetry={syncChip ? async () => {
            for (const row of syncRows.filter(r => sel[r.id] && r.retryable)) await retrySyncRow(row)
            setSel({})
          } : handleSyncOrders} />
        {isError && !data ? <div className="rounded-[4px] border p-4 text-center text-sm"><p className="mb-2 font-semibold">{classifyApiError(error).message}</p><Button size="sm" variant="outline" onClick={() => refetch()}>Retry</Button></div>
        : syncChip ? (syncRowsLoading ? <SkeletonRows /> : (
          <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
            <colgroup><col style={{ width: 32 }} /><col style={{ width: 168 }} /><col />
              <col style={{ width: 124 }} /><col style={{ width: 188 }} /><col style={{ width: 84 }} /></colgroup>
            <TableHeader><TableRow>
              <TableHead className="w-8"><input type="checkbox" className="h-4 w-4" aria-label="Select all"
                checked={syncRows.length > 0 && syncRows.every(r => sel[r.id])}
                onChange={e => setSel(Object.fromEntries(syncRows.map(r => [r.id, e.target.checked])))} /></TableHead>
              <TableHead>{syncChip === 'failed' ? 'Failed delivery' : 'Pending attempt'}</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Sync</TableHead>
              <TableHead>Seen</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {syncRows.length ? syncRows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell><input type="checkbox" className="h-4 w-4" aria-label="Select row"
                    checked={!!sel[row.id]}
                    onChange={e => setSel({ ...sel, [row.id]: e.target.checked })} /></TableCell>
                  <TableCell>
                    <div className="min-w-0 break-words font-medium leading-snug">{row.externalOrderId ? `Store order ${row.externalOrderId}` : humanize(row.topic ?? 'Order delivery')}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {row.topic ? humanize(row.topic) : ''}{row.occurrences && row.occurrences > 1 ? ` · ${row.occurrences}×` : ''}
                      {row.attemptNo ? `attempt ${row.attemptNo}` : ''}</div>
                  </TableCell>
                  <TableCell className="whitespace-normal"><span className="break-words text-[12px] font-semibold leading-snug text-destructive">{cleanMsg(row.reason)}</span></TableCell>
                  <TableCell><Pill tone={row.kind === 'failed' ? 'r' : 'a'}>{row.kind === 'failed' ? 'Failed' : 'Sync pending'}</Pill></TableCell>
                  <TableCell className="min-w-0 whitespace-normal"><span className="block min-w-0 break-words text-xs leading-snug text-muted-foreground">{fmtDateTime(row.lastSeenAt)}</span></TableCell>
                  <TableCell><div className="flex justify-end">
                    <Button size="sm" variant="outline" className="h-8 rounded-[4px]"
                      disabled={!row.retryable || retryingId === row.id}
                      title={row.retryable ? 'Retry this row' : 'This failure cannot be replayed automatically'}
                      onClick={() => retrySyncRow(row)}>
                      <RefreshCw className="mr-1 h-3 w-3" /> Retry</Button></div></TableCell>
                </TableRow>
              )) : (
                <TableRow><TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  {syncChip === 'failed' ? 'No failed order deliveries.' : 'No orders are waiting to sync.'}
                </TableCell></TableRow>
              )}
            </TableBody>
          </Table>
        )) : isLoading ? <SkeletonRows /> : (
          <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
            <colgroup><col style={{ width: 32 }} /><col style={{ width: 152 }} /><col />
              <col style={{ width: 92 }} /><col style={{ width: 112 }} />
              <col style={{ width: 188 }} /></colgroup>
            <TableHeader>
              {table.getHeaderGroups().map((hg) => (
                <TableRow key={hg.id}>
                  {hg.headers.map((h) => (
                    <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.length ? (
                table.getRowModel().rows.map((r) => (
                  <TableRow key={r.id}>
                    {r.getVisibleCells().map((c) => (
                      <TableCell key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                    No orders from this store yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <Button className="rounded-[4px]" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            Prev
          </Button>
          <span>Page {page} of {totalPages}{isFetching ? ' · refreshing…' : ''}</span>
          <Button className="rounded-[4px]" size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Next
          </Button>
          <div className="w-32 shrink-0"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" options={[{ id: '10', label: '10 / page' }, { id: '25', label: '25 / page' },
            { id: '50', label: '50 / page' }]} value={String(perPage)}
            onChange={(v) => { setPerPage(Number(v) || 10); setPage(1) }} /></div>
        </div>
      </CardContent>
    </Card>
  )
}

// ─── Synchronization: this store's runs + three manual triggers ────────────

function formatDuration(run: SyncRunResponse): string {
  if (!run.finishedAt) return 'running…'
  const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function SyncSettingsRows({ storeId, store }: { storeId: string; store: StoreResponse }) {
  const queryClient = useQueryClient()
  const settings = (store.settings ?? {}) as Record<string, any>
  const scope = { products: true, orders: true, stock: true, ...(settings.syncScope ?? {}) }
  const direction = { products: 'both', orders: 'pull', stock: 'both', ...(settings.syncDirection ?? {}) }
  const [busy, setBusy] = useState(false)
  async function save(patch: Parameters<typeof storesApi.update>[1], msg: string) {
    setBusy(true)
    try { await storesApi.update(storeId, patch); toast.success(msg)
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.all })
    } catch (e: any) { toast.error(e?.response?.data?.message ?? 'Save failed') }
    finally { setBusy(false) }
  }
  const rows = [
    ['products', 'Products', 'Titles, prices, images and variants'],
    ['orders', 'Orders', 'New orders arrive in EcoMate automatically'],
    ['stock', 'Stock', 'Inventory levels stay matched both ways'],
  ] as const
  return <div>
    <div className="mb-1 flex items-center gap-2">
      <div className="flex-1"><b className="text-sm">Sync settings</b>
        <div className="text-xs text-muted-foreground">Changes apply instantly</div></div>
    </div>
    {rows.map(([key, title, sub]) => <div key={key}
      className="flex flex-wrap items-center gap-2.5 border-b py-2 last:border-0">
      <div className="min-w-40 flex-1"><div className="text-[13px] font-bold">{title}</div>
        <div className="text-xs text-muted-foreground">{sub}</div></div>
      <select aria-label={`${title} direction`} disabled={busy} value={direction[key]}
        className="h-8 rounded-[4px] border bg-background px-1.5 text-xs font-semibold"
        onChange={e => save({ syncDirection: { [key]: e.target.value as any } }, 'Sync direction updated')}>
        <option value="both">Both ways</option><option value="pull">Pull only</option>
        <option value="push">Push only</option></select>
      <button type="button" role="switch" aria-checked={!!scope[key]} aria-label={`Auto-sync ${title}`}
        disabled={busy}
        className={`relative h-6 w-[42px] shrink-0 rounded-full border border-black/15 transition-colors dark:border-white/20 ${scope[key] ? 'bg-primary' : 'bg-muted'}`}
        onClick={() => save({ syncScope: { [key]: !scope[key] } },
          `Auto-sync ${!scope[key] ? 'on' : 'off'} for ${key}`)}>
        <span className={`absolute top-[2px] h-[18px] w-[18px] rounded-full border border-black/15 bg-white shadow transition-all dark:border-white/25 ${scope[key] ? 'left-[20px]' : 'left-[2px]'}`} />
      </button>
    </div>)}
  </div>
}

function StoreSyncTab({ storeId, store }: { storeId: string; store: StoreResponse }) {
  const brandStyle = useChannelBrandStyle()
  const queryClient = useQueryClient()
  const { data: runs, isLoading, isError: runsError, error: runsErr, refetch: refetchRuns } = useStoreSyncRuns(storeId)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [pending, setPending] = useState<'PRODUCT' | 'ORDERS' | 'STOCK' | null>(null)
  const [runPage,setRunPage]=useState(1)

  const list = useMemo(() => runs ?? [], [runs])
  const failedRuns = list.filter((r) => r.status === 'FAILED' || r.status === 'PARTIAL').length
  const productRunning = list.some((r) => r.status === 'RUNNING' && (r.scope === 'PRODUCT' || r.scope === 'PUBLISH'))
  const ordersRunning = list.some((r) => r.status === 'RUNNING' && (r.scope === 'RECONCILE' || r.scope === 'ORDER_INGEST'))
  const stockRunning = list.some((r) => r.status === 'RUNNING' && r.scope === 'STOCK')

  function invalidateRuns() {
    queryClient.invalidateQueries({ queryKey: SYNC_KEYS.runs })
    queryClient.invalidateQueries({ queryKey: SYNC_KEYS.runsByStore(storeId) })
  }

  async function handleSyncProducts() {
    setPending('PRODUCT')
    try {
      const res = await syncApi.triggerStoreSync(storeId, 'PRODUCT')
      toast.success(`Product sync started (run ${res.runId})`)
      invalidateRuns()
    } catch (e: unknown) {
      handleServerError(e)
    } finally {
      setPending(null)
    }
  }

  async function handleSyncOrders() {
    setPending('ORDERS')
    try {
      const res = await syncApi.reconcileOrders(storeId)
      toast.success(`Order reconcile started (run ${res.runId})`)
      invalidateRuns()
    } catch (e: unknown) {
      handleServerError(e)
    } finally {
      setPending(null)
    }
  }

  async function handleSyncStock() {
    setPending('STOCK')
    try {
      const res = await syncApi.stockSync(storeId)
      toast.success(`Stock sync started (run ${res.runId})`)
      invalidateRuns()
    } catch (e: unknown) {
      const status = (e as { response?: { status?: number } })?.response?.status
      if (status === 404) {
        toast.error('Stock sync is not available yet (backend still deploying) — try again shortly')
      } else {
        handleServerError(e)
      }
    } finally {
      setPending(null)
    }
  }

  const columns = useMemo<ColumnDef<AdminTableFeatures, SyncRunResponse>[]>(() => [
    {
      accessorKey: 'status',
      header: 'Status',
      cell: ({ row }) => <Badge className="whitespace-nowrap rounded-[2px]" variant={runStatusTone(row.original.status) as never}>{humanize(row.original.status)}</Badge>,
    },
    {
      accessorKey: 'scope',
      header: 'Scope',
      cell: ({ row }) => <span className="text-sm">{humanize(row.original.scope)}</span>,
    },
    {
      accessorKey: 'triggerType',
      header: 'Trigger',
      cell: ({ row }) => <span className="text-sm text-muted-foreground">{humanize(row.original.triggerType)}</span>,
    },
    {
      accessorKey: 'startedAt',
      header: 'Started',
      cell: ({ row }) => (
        <span className="block min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">{fmtDateTime(row.original.startedAt)}</span>
      ),
    },
    {
      id: 'duration',
      header: 'Duration',
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{formatDuration(row.original)}</span>,
    },
    {
      id: 'actions',
      header: () => <div className="text-right">Detail</div>,
      cell: ({ row }) => (
        <div className="text-right">
          <Button className="rounded-[4px]" size="sm" variant="outline" onClick={() => setDetailId(row.original.id)}>Detail</Button>
        </div>
      ),
    },
  ], [])

  const table = useTable({
    features: adminTableFeatures,
    data: list.slice((runPage-1)*25,runPage*25),
    columns,
    // Server-backed facet: the store filter is a server query (?storeId=);
    // the run list for one store is complete, rendered as a single page.
    manualPagination: true,
  })

  return (
    <>
      <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
        <CardHeader className="px-5">
          <CardTitle className="text-base">Synchronization</CardTitle>
          <CardDescription>Manual sync runs for this store</CardDescription>
        </CardHeader>
        <CardContent className="min-w-0 max-w-full space-y-4">
          <SyncSettingsRows storeId={storeId} store={store} />
          <div className="flex flex-wrap gap-2">
            <Button className="rounded-[4px]"
              size="sm"
              variant="outline"
              disabled={productRunning || pending === 'PRODUCT'}
              onClick={handleSyncProducts}>
            
              {(pending === 'PRODUCT' || productRunning) && <EcoMateLoader size="sm" className="mr-1" />}
              Sync products
            </Button>
            <Button className="rounded-[4px]"
              size="sm"
              variant="outline"
              disabled={ordersRunning || pending === 'ORDERS'}
              onClick={handleSyncOrders}>
            
              {(pending === 'ORDERS' || ordersRunning) && <EcoMateLoader size="sm" className="mr-1" />}
              Sync orders
            </Button>
            <Button className="rounded-[4px]"
              size="sm"
              variant="outline"
              disabled={stockRunning || pending === 'STOCK'}
              onClick={handleSyncStock}>
            
              {(pending === 'STOCK' || stockRunning) && <EcoMateLoader size="sm" className="mr-1" />}
              Sync stock only
            </Button>
            <ImportProductsButton storeId={storeId} store={store} />
            <Link to="/op/channels/sync-center">
              <Button className="rounded-[4px]" size="sm" variant="outline">Open Sync Center</Button>
            </Link>
          </div>
          {isLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <EcoMateLoader size="sm" /> Loading runs…
            </div>
          ) : runsError && !runs ? (
            <div className="rounded-[4px] border p-4 text-center text-sm"><p className="mb-2 font-semibold">{classifyApiError(runsErr).message}</p><Button size="sm" variant="outline" onClick={() => refetchRuns()}>Retry</Button></div>
          ) : (
            <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
              <colgroup><col style={{ width: 104 }} /><col style={{ width: 112 }} />
                <col style={{ width: 112 }} /><col style={{ width: 188 }} /><col style={{ width: 80 }} />
                <col style={{ width: 84 }} /></colgroup>
              <TableHeader>
                {table.getHeaderGroups().map((hg) => (
                  <TableRow key={hg.id}>
                    {hg.headers.map((h) => (
                      <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.length ? (
                  table.getRowModel().rows.map((r) => {
                    return (
                      <TableRow key={r.id}>
                        {r.getVisibleCells().map((c) => (
                          <TableCell key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</TableCell>
                        ))}
                      </TableRow>
                    )
                  })
                ) : (
                  <TableRow>
                    <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                      No sync runs for this store yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
          {list.length > 25 && <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Button size="sm" variant="outline" className="rounded-[4px]" disabled={runPage<=1} onClick={()=>setRunPage(runPage-1)}>Prev</Button>
            <span>{`Page ${runPage} of ${Math.ceil(list.length/25)} · ${list.length} runs`}</span>
            <Button size="sm" variant="outline" className="rounded-[4px]" disabled={runPage>=Math.ceil(list.length/25)} onClick={()=>setRunPage(runPage+1)}>Next</Button></div>}
          {/* Failures are NOT re-listed here: the table above already shows
              every FAILED/PARTIAL run with its status, failure summary and
              Detail action, so the old "Needs attention" block printed the
              same rows twice (the reported duplicate sync failures). A count
              keeps the signal without repeating the failure. */}
          {failedRuns > 0 && (
            <p className="text-xs font-semibold text-destructive">
              {`${failedRuns} sync ${failedRuns === 1 ? 'run needs' : 'runs need'} attention — see the failed rows above.`}
            </p>
          )}
        </CardContent>
      </Card>

      <Sheet open={!!detailId} onOpenChange={(open) => { if (!open) setDetailId(null) }}>
        <SheetContent style={brandStyle} className="w-full sm:max-w-xl rounded-none">
          <SheetHeader><SheetTitle>Sync run detail</SheetTitle></SheetHeader>
          {detailId && <SyncRunDetail runId={detailId} />}
        </SheetContent>
      </Sheet>
    </>
  )
}

// ─── Activity: sync run history + issues + overrides + attempts (read-only) ─
// Small read-only tables are duplicated here (instead of importing the
// action-bearing rows from sync-center) so this tab can never resolve,
// ignore, retry or force anything.

function StoreActivityTab({ storeId, storeName }: { storeId: string; storeName?: string }) {
  const { data: issues, isLoading: issuesLoading, isError: issuesError, error: issuesErr, refetch: refetchIssues } = useStoreSyncIssues(storeId)
  const { data: history, isLoading: historyLoading } = useStoreOverridesHistory(storeId)
  const { data: attempts, isLoading: attemptsLoading } = useStoreSyncAttempts(storeId)
  // Sync-run history, the one source that ALWAYS has rows for a working
  // store: before this the tab was built from exception/audit tables only, so
  // a normally-syncing store showed three empty cards (the reported empty
  // Activity tab). The exception cards below stay — they are activity too.
  const { data: runs, isLoading: runsLoading } = useStoreSyncRuns(storeId)
  const activityRuns = useMemo(() => (runs ?? []).slice(0, 10), [runs])

  const issueRows = useMemo(() => {
    const seen = new Map<string, SyncIssueResponse>()
    for (const issue of ((issues ?? []) as SyncIssueResponse[])) {
      const key = [issue.code, issue.storeId, issue.productId ?? issue.productSku ?? '', issue.field ?? '', cleanMsg(issue.message)].join('|')
      const prev = seen.get(key)
      if (!prev) seen.set(key, issue)
      else if (String(issue.lastSeenAt) > String(prev.lastSeenAt)) seen.set(key, { ...issue, occurrences: prev.occurrences + issue.occurrences })
      else seen.set(key, { ...prev, occurrences: prev.occurrences + issue.occurrences })
    }
    return [...seen.values()]
  }, [issues])
  const historyRows = useMemo(() => {
    const seen = new Map<string, OverrideAuditItem & { occurrences?: number }>()
    for (const row of ((history ?? []) as OverrideAuditItem[])) {
      const key = [row.storeId ?? '', row.productId ?? row.productSku ?? '', row.field ?? row.objectType, row.status, cleanMsg(row.reason)].join('|')
      const prev = seen.get(key)
      if (!prev) seen.set(key, { ...row, occurrences: (row as any).occurrences ?? 1 })
      else if (String(row.createdAt) > String(prev.createdAt)) seen.set(key, { ...row, occurrences: (prev.occurrences ?? 1) + ((row as any).occurrences ?? 1) })
      else seen.set(key, { ...prev, occurrences: (prev.occurrences ?? 1) + ((row as any).occurrences ?? 1) })
    }
    return [...seen.values()]
  }, [history])
  const attemptRows = useMemo(() => {
    const seen = new Map<string, any>()
    for (const row of ((attempts ?? []) as any[])) {
      const key = [row.status, row.objectType, row.objectKey, row.errorCategory ?? '', cleanMsg(row.errorMessage)].join('|')
      const prev = seen.get(key)
      if (!prev) seen.set(key, { ...row, occurrences: 1 })
      else if (String(row.createdAt) > String(prev.createdAt)) seen.set(key, { ...row, occurrences: prev.occurrences + 1 })
      else seen.set(key, { ...prev, occurrences: prev.occurrences + 1 })
    }
    return [...seen.values()]
  }, [attempts])

  const issueColumns = useMemo<ColumnDef<AdminTableFeatures, SyncIssueResponse>[]>(() => [
    {
      accessorKey: 'code',
      header: 'Issue',
      cell: ({ row }) => <Badge variant="outline" className="max-w-full whitespace-normal break-words text-left rounded-[2px]">{humanize(row.original.code)}</Badge>,
    },
    {
      accessorKey: 'message',
      header: 'Message',
      cell: ({ row }) => (
        <div className="min-w-0 whitespace-normal text-sm">
          <div className="min-w-0 break-words leading-snug">{cleanMsg(row.original.message) === '—' ? 'Issue details not recorded' : cleanMsg(row.original.message)}</div>
          {row.original.field && <Badge variant="secondary" className="mt-1 whitespace-normal break-all text-left rounded-[2px]">{humanize(row.original.field)}</Badge>}
        </div>
      ),
    },
    {
      accessorKey: 'occurrences',
      header: '×',
      cell: ({ row }) => <span className="text-sm text-muted-foreground">×{row.original.occurrences}</span>,
    },
    {
      accessorKey: 'status',
      header: 'Status',
      cell: ({ row }) => <Badge className="whitespace-nowrap rounded-[2px]" variant="outline">{humanize(row.original.status)}</Badge>,
    },
    {
      accessorKey: 'lastSeenAt',
      header: 'Last seen',
      cell: ({ row }) => (
        <span className="block min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">{fmtDateTime(row.original.lastSeenAt)}</span>
      ),
    },
  ], [])

  const historyColumns = useMemo<ColumnDef<AdminTableFeatures, OverrideAuditItem>[]>(() => [
    {
      accessorKey: 'status',
      header: 'Status',
      cell: ({ row }) => <Badge className="whitespace-nowrap rounded-[2px]" variant="outline">{humanize(row.original.status)}</Badge>,
    },
    {
      id: 'what',
      header: 'Field',
      cell: ({ row }) => (
        <span className="whitespace-normal break-words text-sm">{humanize(row.original.field ?? row.original.objectType)}</span>
      ),
    },
    {
      accessorKey: 'createdAt',
      header: 'Recorded',
      cell: ({ row }) => (
        <span className="block min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">
          {row.original.createdAt ? fmtDateTime(row.original.createdAt) : '—'}
        </span>
      ),
    },
    {
      accessorKey: 'reason',
      header: 'Reason',
      cell: ({ row }) => (
        <span className="block min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">{cleanMsg(row.original.reason)}{(row.original as any).occurrences > 1 ? ` · ×${(row.original as any).occurrences}` : ''}</span>
      ),
    },
  ], [])

  const attemptColumns = useMemo<ColumnDef<AdminTableFeatures, { id: string; status: string; objectType: string; objectKey: string; errorCategory?: string | null; createdAt: string }>[]>(
    () => [
      {
        accessorKey: 'status',
        header: 'Status',
        cell: ({ row }) => (
          <Badge className="rounded-[2px]" variant={row.original.status === 'FAILED' || row.original.status === 'DEAD' ? 'destructive' : 'outline'}>
            {humanize(row.original.status)}
          </Badge>
        ),
      },
      {
        id: 'object',
        header: 'Object',
        cell: ({ row }) => (
          <span className="whitespace-normal break-words text-sm text-muted-foreground">
            {(!isUuidLike((row.original as any).productName) && (row.original as any).productName) || humanize(row.original.objectType)}{(row.original as any).productSku && !isUuidLike((row.original as any).productSku) ? ` · ${(row.original as any).productSku}` : ''}{(row.original as any).occurrences > 1 ? ` · ×${(row.original as any).occurrences}` : ''}
          </span>
        ),
      },
      {
        accessorKey: 'errorCategory',
        header: 'Error',
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">{humanize(row.original.errorCategory)}</span>
        ),
      },
      {
        accessorKey: 'createdAt',
        header: 'Created',
        cell: ({ row }) => (
          <span className="block min-w-0 whitespace-normal break-words text-xs leading-snug text-muted-foreground">{fmtDateTime(row.original.createdAt)}</span>
        ),
      },
    ],
    [],
  )

  const issueTable = useTable({
    features: adminTableFeatures,
    data: issueRows,
    columns: issueColumns,
    manualPagination: true,
  })
  const historyTable = useTable({
    features: adminTableFeatures,
    data: historyRows,
    columns: historyColumns,
    manualPagination: true,
  })
  const attemptTable = useTable({
    features: adminTableFeatures,
    data: attemptRows,
    columns: attemptColumns,
    manualPagination: true,
  })

  return (
    <div className="space-y-4">
      <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
        <CardHeader className="px-5">
          <CardTitle className="text-base">Recent sync activity</CardTitle>
          <CardDescription>What this store has been doing — newest first</CardDescription>
        </CardHeader>
        <CardContent className="min-w-0 max-w-full">
          {runsLoading ? (
            <p className="text-sm text-muted-foreground">Loading activity…</p>
          ) : activityRuns.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sync activity for this store yet.</p>
          ) : (
            <ul className="divide-y">
              {activityRuns.map((run) => {
                const failed = run.status === 'FAILED' || run.status === 'PARTIAL'
                return (
                  <li key={run.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
                    <Badge className="shrink-0 whitespace-nowrap rounded-[2px]" variant={runStatusTone(run.status) as never}>{humanize(run.status)}</Badge>
                    <span className="shrink-0 text-sm font-semibold">{humanize(run.scope)}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{fmtDateTime(run.startedAt)}</span>
                    <span className="min-w-0 flex-1 break-words text-xs leading-snug text-muted-foreground">
                      {failed
                        ? failureSummary(run, storeName).sentence
                        : `${run.createdCount} created · ${run.updatedCount} updated${run.skippedCount ? ` · ${run.skippedCount} skipped` : ''}${run.failedCount ? ` · ${run.failedCount} failed` : ''}`}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
        <CardHeader className="px-5">
          <CardTitle className="text-base">Issues ({issueRows.length})</CardTitle>
        </CardHeader>
        <CardContent className="min-w-0 max-w-full">
          {issuesLoading ? (
            <p className="text-sm text-muted-foreground">Loading issues…</p>
          ) : issuesError && !issues ? (
            <div className="rounded-[4px] border p-4 text-center text-sm"><p className="mb-2 font-semibold">{classifyApiError(issuesErr).message}</p><Button size="sm" variant="outline" onClick={() => refetchIssues()}>Retry</Button></div>
          ) : issueRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No issues for this store.</p>
          ) : (
            <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
              <colgroup><col style={{ width: 148 }} /><col /><col style={{ width: 40 }} />
                <col style={{ width: 96 }} /><col style={{ width: 188 }} /></colgroup>
              <TableHeader>
                {issueTable.getHeaderGroups().map((hg) => (
                  <TableRow key={hg.id}>
                    {hg.headers.map((h) => (
                      <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {issueTable.getRowModel().rows.map((r) => (
                  <TableRow key={r.id}>
                    {r.getVisibleCells().map((c) => (
                      <TableCell key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
        <CardHeader className="px-5">
          <CardTitle className="text-base">Override history ({historyRows.length})</CardTitle>
        </CardHeader>
        <CardContent className="min-w-0 max-w-full">
          {historyLoading ? (
            <p className="text-sm text-muted-foreground">Loading override history…</p>
          ) : historyRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No override actions recorded for this store yet.</p>
          ) : (
            <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
              <colgroup><col style={{ width: 104 }} /><col />
                <col style={{ width: 188 }} /><col style={{ width: 196 }} /></colgroup>
              <TableHeader>
                {historyTable.getHeaderGroups().map((hg) => (
                  <TableRow key={hg.id}>
                    {hg.headers.map((h) => (
                      <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {historyTable.getRowModel().rows.map((r) => (
                  <TableRow key={r.id}>
                    {r.getVisibleCells().map((c) => (
                      <TableCell key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card className="min-w-0 max-w-full overflow-hidden rounded-[4px] shadow-none">
        <CardHeader className="px-5">
          <CardTitle className="text-base">Recent attempts ({attemptRows.length})</CardTitle>
        </CardHeader>
        <CardContent className="min-w-0 max-w-full">
          {attemptsLoading ? (
            <p className="text-sm text-muted-foreground">Loading attempts…</p>
          ) : attemptRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No attempts in the 90-day window.</p>
          ) : (
            <Table className="w-full table-fixed [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:align-top [&_th]:whitespace-normal">
              <colgroup><col style={{ width: 104 }} /><col />
                <col style={{ width: 132 }} /><col style={{ width: 188 }} /></colgroup>
              <TableHeader>
                {attemptTable.getHeaderGroups().map((hg) => (
                  <TableRow key={hg.id}>
                    {hg.headers.map((h) => (
                      <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {attemptTable.getRowModel().rows.map((r) => (
                  <TableRow key={r.id}>
                    {r.getVisibleCells().map((c) => (
                      <TableCell key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
