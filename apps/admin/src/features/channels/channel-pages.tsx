import { useState, type CSSProperties, type ReactNode } from 'react'
import { classifyApiError } from '@/lib/api-error'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { toast } from 'sonner'
import { AlertTriangle, Check, Download, ExternalLink, Globe, ImageIcon, MessageCircle, Minus, Phone, Plus, Search, Store, Trash2, X } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { getPosUrl } from '@/lib/utils'
import { ProductSkuCombobox } from '@/features/inventory/components/product-sku-combobox'
import { MediaPicker } from '@/components/media-picker'
import { SafeImage } from '@/components/safe-image'
import { mediaUrl } from '@/features/media/api'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { channelEntitiesApi, POS_ROLE_LABELS, type ChannelEntity, type PosRole, type Showroom } from './entities-api'
import { CHANNELS_OVERVIEW_KEY, invalidateChannelCounts, useStores } from './hooks'
import { usePublicBranding } from '@/features/auth/use-public-branding'
import { brandAccentVars } from '@/components/layout/brand-accent'
import { Skeleton } from '@/components/ui/skeleton'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { countWebsites, websitesApi } from './websites/api'

const PLATFORMS = ['facebook','instagram','whatsapp','tiktok','telegram','threads']
export const PLATFORM_LABELS: Record<string,string> = { facebook:'Facebook', instagram:'Instagram', whatsapp:'WhatsApp', tiktok:'TikTok', telegram:'Telegram', threads:'Threads' }
export const fmtDateTime = (v?: string | Date | null) => {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZone:'Asia/Dhaka',timeZoneName:'short'}).format(d)
}
/** Date-only twin of fmtDateTime (same en-GB / Asia/Dhaka rendering, no
 *  time or zone): for calendar-day values (report range, by-day rows,
 *  Z-report date) that previously went through fmtDateTime at midnight and
 *  showed a fake '12:00 am GMT+6' beside the native date input's own
 *  locale format — three formats for one day. A bare 'YYYY-MM-DD' is read
 *  as that Dhaka calendar day, never shifted by the browser timezone. */
export const fmtDate = (v?: string | Date | null) => {
  if (!v) return '—'
  const d = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00+06:00`) : new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('en-GB',{day:'2-digit',month:'short',year:'numeric',timeZone:'Asia/Dhaka'}).format(d)
}
/** Rewrite dates embedded in backend free text to the same formats:
 *  ISO instants and DD/MM/YYYY[, ] HH:MM[:SS] (Dhaka wall time, the shape
 *  the old one-off 'Last heartbeat' regex handled only at string start)
 *  become fmtDateTime; bare YYYY-MM-DD becomes fmtDate. Anything else is
 *  left untouched. */
export const normalizeChannelDates = (s: string) => s
  .replace(/\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:?\d{2})?\b/g,
    (_m, day, time, zone) => fmtDateTime(`${day}T${time}${zone ?? '+06:00'}`))
  .replace(/\b(\d{2})\/(\d{2})\/(\d{4}),? (\d{2}:\d{2}(?::\d{2})?)\b/g,
    (_m, dd, mm, yyyy, time) => fmtDateTime(`${yyyy}-${mm}-${dd}T${time}+06:00`))
  .replace(/\b\d{4}-\d{2}-\d{2}\b/g, (day) => fmtDate(day))
export const isUuidLike = (v?: string | null) => !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
/** Strip internal references (UUIDs, rule codes, deviation asides) from
 * operator-facing text. The old one-regex version left fragments such as
 * "(operator-directed" behind and ate the rest of unparenthesised clauses. */
export const cleanChannelText = (v?: string | null) => {
  if (!v) return '—'
  const cleaned = normalizeChannelDates(v)
    // Parenthetical internal asides, incl. one nesting level:
    // "(operator-directed deviation from BR-13/BR-16)", "(BR-17)".
    .replace(/\((?:[^()]|\([^()]*\))*\)/g, (m) =>
      /\b(?:deviations?|operator[-\s]directed)\b/i.test(m) ||
      /^\(\s*(?:BR|P)-?\d+(?:\s*[/,+]\s*(?:BR|P)-?\d+)*\s*\)$/i.test(m) ? '' : m)
    // Standalone internal deviation phrase, bounded by its rule codes so
    // the rest of the sentence survives (the old clause-eating regex left
    // fragments like "Rejected per )" and deleted legitimate text such as
    // "Stock deviation detected: quantity differs").
    .replace(/\b(?:operator[-\s]directed\s+)?deviations?\s+from\s+(?:BR|P)-?\d+(?:\s*[/,+]\s*(?:BR|P)-?\d+)*/gi, '')
    .replace(/\boperator[-\s]directed\s+deviations?\b/gi, '')
    .replace(/\bper\s+deviation\s+note\b/gi, '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
    .replace(/\b[0-9a-f]{32,}\b/gi, '')
    .replace(/\b(?:BR|P)-?\d+\b/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,.;:])\s*([,.;:])/g, '$1')
    .replace(/^[\s·—–-]+|[\s·—–-]+$/g, '')
    .trim()
  return cleaned || '—'
}
export const humanize = (v?: string | null) => {
  if (!v || isUuidLike(v)) return '—'
  const cleaned = cleanChannelText(v)
  if (cleaned === '—') return cleaned
  const acronyms: Record<string,string> = { api:'API', id:'ID', ip:'IP', sku:'SKU', url:'URL' }
  return cleaned.replace(/[_-]+/g,' ').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/\s{2,}/g,' ').trim()
    .split(' ').map((w,i) => acronyms[w.toLowerCase()] ?? (i===0 ? w.charAt(0).toUpperCase()+w.slice(1).toLowerCase() : w.toLowerCase())).join(' ')
}
/** A connected, auto-syncing store with no sync in 24h (or none ever)
 *  needs attention — "Connected" alone would hide a dead sync. */
export const isStoreSyncStale = (s: { status?: string; autoSyncEnabled?: boolean; lastSyncAt?: string | Date | null; createdAt?: string | Date | null }) => {
  if (s.status !== 'CONNECTED' || s.autoSyncEnabled === false) return false
  const cutoff = Date.now() - 24*60*60*1000
  if (s.lastSyncAt) { const t = new Date(s.lastSyncAt).getTime(); return Number.isNaN(t) || t < cutoff }
  // No sync yet is only stale once the store itself is over a day old —
  // a just-connected store is not a problem.
  return !!s.createdAt && new Date(s.createdAt).getTime() < cutoff
}

/** Tenant brand_primary as the ONE Sales Channels accent, scoped via CSS
 * variables so primary CTAs / active tabs & chips / selected & focus states /
 * key icons & links / subtle tints all follow it without touching the global
 * admin theme or semantic status colours. Source: GET
 * /system-settings/branding (colors.primary = brand_primary, backend default
 * #1446CB); fallback EcoMate #1446CB while loading / on error. Dialogs portal
 * to <body>, so DialogContent/SheetContent in these files also receive
 * useChannelBrandStyle() directly. */
export function useChannelBrandStyle(): CSSProperties {
  const { branding } = usePublicBranding()
  const vars = brandAccentVars(branding?.colors.primary)
  return {
    '--channels-brand': vars['--brand-accent'],
    '--primary': vars['--primary'],
    '--primary-foreground': vars['--primary-foreground'],
    '--ring': vars['--ring'],
    '--accent': vars['--accent'],
    '--accent-foreground': vars['--accent-foreground'],
    '--brand-accent': vars['--brand-accent'],
    '--primary-ink': vars['--primary-ink'],
    '--primary-soft': vars['--primary-soft'],
  } as CSSProperties
}
export function ChannelsBrandScope({ children }: { children: ReactNode }) {
  const style = useChannelBrandStyle()
  return <div style={style} className="contents [accent-color:var(--channels-brand)] [&_[data-slot='tabs-trigger'][data-state='active']]:bg-primary/10 [&_[data-slot='tabs-trigger'][data-state='active']]:text-primary-ink [&_th]:bg-primary/5">{children}</div>
}
const plural=(n:number,one:string,many=one+'s')=>`${n} ${n===1?one:many}`
const err = (e: any) => toast.error(e?.response?.data?.message ?? 'Failed')
/** Loading placeholder for a count — never a false transient 0. */
export const CountSkeleton = () => <Skeleton className="inline-block h-3.5 w-6 align-middle" aria-label="Loading" />
function Shell({ title, icon, children }: any) {
  return (<ChannelsBrandScope><Header fixed><div className="flex items-center gap-2"><span className="flex h-8 w-8 items-center justify-center rounded-[4px] bg-primary/10 text-primary-ink">{icon}</span><h1 className="font-semibold">{title}</h1></div>
    <div className="ml-auto flex items-center gap-2"><ThemeSwitch /><ProfileDropdown /></div></Header>
    <Main><div className="mx-auto w-full min-w-0 max-w-[1560px]">{children}</div></Main></ChannelsBrandScope>)
}
function Avatar({ name, logoUrl, large }: { name: string; logoUrl?: string | null; large?: boolean }) {
  const cls = large ? 'h-[46px] w-[46px] text-lg' : 'h-[34px] w-[34px] text-sm'
  return logoUrl
    ? <SafeImage src={mediaUrl(logoUrl)} alt="" className={`${cls} shrink-0 rounded-[4px] object-cover`} />
    : <span className={`${cls} flex shrink-0 items-center justify-center rounded-[4px] bg-primary font-extrabold text-primary-foreground`}>{name.slice(0,1).toUpperCase()}</span>
}
export function Pill({ tone, children }: { tone: 'g' | 'r' | 'a' | 'n'; children: React.ReactNode }) {
  const cls = { g: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
    r: 'bg-destructive/15 text-destructive', a: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
    n: 'bg-muted text-muted-foreground' }[tone]
  const dot = { g: 'bg-emerald-500', r: 'bg-destructive', a: 'bg-amber-500', n: 'bg-muted-foreground' }[tone]
  return <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-extrabold ${cls}`}>
    <i className={`h-2 w-2 rounded-full ${dot}`} />{children}</span>
}
/** Real media-library uploader (upload + library + URL inside the picker). */
function LogoField({ label, value, onChange }: { label: string; value?: string | null; onChange: (v: string) => void }) {
  const [picker, setPicker] = useState(false)
  return <div><Label>{label}</Label>
    <div className="flex items-center gap-2">
      {value ? <SafeImage src={mediaUrl(value)} alt="" className="h-10 w-10 rounded-[4px] border object-cover" />
        : <span className="flex h-10 w-10 items-center justify-center rounded-[4px] border bg-muted"><ImageIcon className="h-4 w-4 text-muted-foreground" /></span>}
      <Button type="button" size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => setPicker(true)}>{value ? 'Change' : 'Upload / choose'}</Button>
      {!!value && <Button type="button" size="sm" variant="ghost" className="rounded-[4px] h-8 text-destructive" onClick={() => onChange('')}>Clear</Button>}
    </div>
    <MediaPicker open={picker} onOpenChange={setPicker} selected={value ? [value] : []} multiple={false}
      onSelect={m => { onChange(m[0] ?? ''); setPicker(false) }} />
  </div>
}

export function ChannelsOverviewPage() {
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: CHANNELS_OVERVIEW_KEY, queryFn: channelEntitiesApi.overview })
  // Native EcoMate Websites belong to this channel's counts:
  // the overview payload counts external stores only, so a
  // native-only tenant read "0 stores / No stores yet" and a
  // second website never moved the number.
  const hasInternal = useEntitlementsStore(st => st.hasFeature('storefront'))
  // GET /stores is gated on the admin_stores feature (route meta),
  // while this overview is deliberately ungated. Firing it for a
  // tenant without external stores (e.g. the demo owner) 403s and
  // the global query handler toasts a permission error on an
  // otherwise fine page — same gate the Website tab already uses.
  const hasExternal = useEntitlementsStore(st => st.hasFeature('admin_stores'))
  const { data: stores } = useStores(hasExternal)
  const { data: websites } = useQuery({
    queryKey: ['websites'], queryFn: websitesApi.list, enabled: hasInternal,
  })
  const native = countWebsites(hasInternal ? websites : undefined)
  const ordersFor = (keys: string[]) => (data?.ordersToday ?? [])
    .filter(o => keys.includes(String(o.channel ?? '').toUpperCase())).reduce((a, o) => a + o.orders, 0)
  const websiteTotal = (data?.website.total ?? 0) + native.total
  const websiteConnected = (data?.website.connected ?? 0) + native.active
  const websiteOpenIssues = data?.website.openIssues ?? 0
  const websiteProblems = data?.website.problems ?? 0
  // The overview payload does not split PENDING from other non-connected
  // statuses, so count it from the store list instead of guessing.
  const websitePending = stores
    ? stores.filter(store => store.kind !== 'NATIVE' && store.status === 'PENDING').length
      + native.pending
    : hasExternal ? null : native.pending
  // Mutually exclusive buckets (sum = total): a connected store with open
  // issues is "needs attention", not both connected AND attention.
  const websiteBuckets = stores ? (() => {
    const ext = stores.filter(s => s.kind !== 'NATIVE')
    const attention = ext.filter(s => s.status === 'CONNECTED' && ((s.openIssues ?? 0) > 0 || s.healthState === 'ATTENTION_REQUIRED' || isStoreSyncStale(s))).length
    const healthy = ext.filter(s => s.status === 'CONNECTED').length - attention
    const pending = ext.filter(s => s.status === 'PENDING').length + native.pending
    const other = Math.max(0, ext.length - healthy - attention
      - ext.filter(s => s.status === 'PENDING').length) + native.other
    return {
      healthy: healthy + native.active, attention, pending, other,
      total: ext.length + native.total,
    }
  })() : null
  const posShowrooms = data?.pos.showrooms ?? 0
  const posOpenNow = data?.pos.openNow ?? 0
  const posTerminalsOnline = data?.pos.terminalsOnline ?? 0
  const posTerminalsTotal = data?.pos.terminalsTotal ?? 0
  const posOfflineQueue = data?.pos.offlineQueue ?? 0
  const posMismatch = posOpenNow > posShowrooms || posTerminalsOnline > posTerminalsTotal
  const cards = [
    { code: 'Website', title: 'Website', to: '/op/channels/website', icon: <Globe className="h-[19px] w-[19px]" />,
      count: websiteTotal, label: websiteTotal===1?'website':'websites',
      sub: websiteBuckets
        ? [`${websiteBuckets.healthy} connected`, ...(websiteBuckets.attention ? [`${websiteBuckets.attention} needs attention`] : []), ...(websiteBuckets.pending ? [`${websiteBuckets.pending} pending`] : []), ...(websiteBuckets.other ? [`${websiteBuckets.other} not connected`] : [])].join(' · ')
        : `${websiteConnected} of ${websiteTotal} connected`, 
      orders: ordersFor(['WEBSITE']), foot: websiteOpenIssues
        ? <span className="font-bold text-destructive">{plural(websiteOpenIssues,'open issue')}</span>
        : websitePending
          ? <span className="font-bold text-amber-600 dark:text-amber-400">{plural(websitePending,'website')} pending setup</span>
          : websiteProblems ? <span className="font-bold text-destructive">{plural(websiteProblems,'website')} {websiteProblems===1?'needs':'need'} attention</span>
          : !websiteTotal ? <span className="font-bold text-muted-foreground">No websites yet</span>
          : websiteConnected === websiteTotal
            ? <span className="font-bold text-emerald-600 dark:text-emerald-400">All connected</span>
            : <span className="font-bold text-amber-600 dark:text-amber-400">{websiteTotal - websiteConnected} not connected</span> },
    { code: 'Showrooms', title: 'Point of Sale', to: '/op/channels/pos', icon: <Store className="h-[19px] w-[19px]" />,
      count: posShowrooms, label: posShowrooms===1?'showroom':'showrooms',
      sub: `${posOpenNow} open now · ${posTerminalsOnline}/${posTerminalsTotal} terminals online`,
      orders: ordersFor(['POS']), foot: posMismatch
        ? <span className="font-bold text-amber-600 dark:text-amber-400">Open count mismatch</span>
        : posTerminalsTotal > posTerminalsOnline
          ? <span className="font-bold text-destructive">{plural(posTerminalsTotal - posTerminalsOnline,'terminal')} offline{posOfflineQueue ? ` · ${posOfflineQueue} queued` : ''}</span>
          : !posShowrooms ? <span className="font-bold text-muted-foreground">No showrooms yet</span>
          : posOpenNow === 0 ? <span className="font-bold text-amber-600 dark:text-amber-400">0 open now</span>
          : posOpenNow < posShowrooms ? <span className="font-bold text-amber-600 dark:text-amber-400">{posOpenNow} of {posShowrooms} open</span>
          : !posTerminalsTotal ? <span className="font-bold text-amber-600 dark:text-amber-400">No terminals yet</span>
          : posOfflineQueue ? <span className="font-bold text-amber-600 dark:text-amber-400">{posOfflineQueue} queued to sync</span>
          : <span className="font-bold text-emerald-600 dark:text-emerald-400">All open</span> },
    { code: 'Accounts', title: 'Chat', to: '/op/channels/messaging', icon: <MessageCircle className="h-[19px] w-[19px]" />,
      count: data?.messaging.entities ?? 0, label: (data?.messaging.entities ?? 0)===1?'account':'accounts', sub: `${data?.messaging.active ?? 0} active · ${data?.messaging.paused ?? 0} paused`,
      orders: ordersFor(['MESSAGING', 'FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK', 'MESSENGER', 'THREADS']),
      foot: !data?.messaging.entities ? <span className="font-bold text-muted-foreground">No accounts yet</span> : data?.messaging.paused ? <span className="font-bold text-amber-600 dark:text-amber-400">{data.messaging.paused} paused</span> : (data?.messaging.active ?? 0) === data.messaging.entities ? <span className="font-bold text-emerald-600 dark:text-emerald-400">All active</span> : <span className="font-bold text-amber-600 dark:text-amber-400">Status mismatch</span> },
    { code: 'Call centers', title: 'Phone Call', to: '/op/channels/phone', icon: <Phone className="h-[19px] w-[19px]" />,
      count: data?.phone.entities ?? 0, label: (data?.phone.entities ?? 0)===1?'call center':'call centers', sub: `${data?.phone.active ?? 0} active · ${data?.phone.paused ?? 0} paused`,
      orders: ordersFor(['PHONE_CALL', 'CALL']), foot: !data?.phone.entities ? <span className="font-bold text-muted-foreground">No call centers yet</span> : data?.phone.paused ? <span className="font-bold text-amber-600 dark:text-amber-400">{data.phone.paused} paused</span> : (data?.phone.active ?? 0) === data.phone.entities ? <span className="font-bold text-emerald-600 dark:text-emerald-400">All lines active</span> : <span className="font-bold text-amber-600 dark:text-amber-400">Status mismatch</span> },
  ]
  const totalOrders = (data?.ordersToday ?? []).reduce((a, o) => a + o.orders, 0)
  if (isError && !data) return <Shell title="Sales Channels" icon={<Store className="h-5 w-5" />}>
    <div className="rounded-[4px] border p-6 text-center text-sm">
      <p className="mb-3 font-semibold">{classifyApiError(error).message}</p>
      <Button size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => refetch()}>Retry</Button>
    </div></Shell>
  return <Shell title="Sales Channels" icon={<Store className="h-5 w-5" />}>
    <div className="mb-3 flex flex-wrap gap-3 text-[13px] text-muted-foreground">
      <span><b className="text-foreground">{cards.length}</b> channel types</span><span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{cards.reduce((a, c) => a + c.count, 0)}</b>} total</span>
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{totalOrders}</b>} {totalOrders===1?'order':'orders'} today</span>
      <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-full bg-destructive" />
        {isLoading ? <CountSkeleton /> : <b className="text-foreground">{data?.attention.length ?? 0}</b>} {(data?.attention.length ?? 0)===1?'needs':'need'} attention</span>
    </div>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {cards.map(c => <Link key={c.code} to={c.to as any} className="block h-full min-w-0">
        <Card className="h-full min-w-0 rounded-[4px] shadow-none hover:border-primary-ink"><CardContent className="min-w-0 p-4">
          <div className="flex items-center justify-between">
            <span className="flex h-9 w-9 items-center justify-center rounded-[4px] bg-primary/10 text-primary-ink">{c.icon}</span>
            <span className="text-[10.5px] font-extrabold tracking-wider text-muted-foreground">{c.code}</span></div>
          <div className="mt-2.5 font-bold">{c.title}</div>
          <div className="text-2xl font-extrabold">{isLoading ? <Skeleton className="inline-block h-6 w-10 align-middle" aria-label="Loading" /> : c.count} <span className="text-[13px] font-semibold text-muted-foreground">{c.label}</span></div>
          <div className="min-w-0 break-words text-xs leading-snug text-muted-foreground">{isLoading ? <Skeleton className="h-3 w-32" aria-label="Loading" /> : c.sub}</div>
          <div className="mt-2 min-w-0 space-y-0.5 border-t pt-2 text-xs leading-snug">
            <span className="block min-w-0 break-words text-muted-foreground">{isLoading ? <Skeleton className="h-3 w-24" aria-label="Loading" /> : `${c.orders} ${c.orders===1?'order':'orders'} today`}</span>
            <span className="block min-w-0 break-words [&>*]:break-words">{isLoading ? <Skeleton className="h-3 w-28" aria-label="Loading" /> : c.foot}</span></div>
        </CardContent></Card></Link>)}
    </div>
    <div className="mt-3 grid gap-3 xl:grid-cols-2">
      <Card className="rounded-[4px] shadow-none"><CardContent className="p-0">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <h2 className="text-[13px] font-extrabold">Needs attention</h2><span className="flex-1" />
          <Link to={"/op/channels/website?view=issues" as any}><Button size="sm" variant="ghost" className="h-8 rounded-[4px]">View all issues</Button></Link></div>
        {(data?.attention ?? []).map(a => <div key={a.kind + a.id} className="flex items-center gap-2.5 border-b px-3 py-2 last:border-0">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] bg-destructive/15 text-destructive">
            <AlertTriangle className="h-3.5 w-3.5" /></span>
          <span className="min-w-0 flex-1"><span className="block min-w-0 break-words text-[13px] font-bold leading-snug">{cleanChannelText(a.title)}</span>
            {!!a.detail && <span className="block min-w-0 break-words text-xs leading-snug text-muted-foreground">{cleanChannelText(a.detail)}</span>}</span>
          <Link to={a.href as any}><Button size="sm" variant="ghost" className="h-8 rounded-[4px]">{a.kind === 'store' ? 'Open store' : 'View terminal'}</Button></Link>
        </div>)}
        {isLoading ? <div className="space-y-2 p-4" aria-label="Loading"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div> : !data?.attention.length && <p className="p-5 text-center text-[13px] font-semibold text-muted-foreground">All clear — nothing needs attention.</p>}
      </CardContent></Card>
      <Card className="rounded-[4px] shadow-none"><CardContent className="p-0">
        <div className="border-b px-3 py-2"><h2 className="text-[13px] font-extrabold">Recent orders by channel</h2></div>
        {(data?.ordersToday ?? []).map(o => <div key={o.channel ?? 'none'} className="flex justify-between border-b px-3 py-2 text-sm last:border-0">
          <span className="font-semibold">{{WEBSITE:'Website',POS:'Point of Sale',MESSAGING:'Chat',PHONE_CALL:'Phone Call',CALL:'Phone Call',FACEBOOK:'Facebook',INSTAGRAM:'Instagram',WHATSAPP:'WhatsApp',TIKTOK:'TikTok',MESSENGER:'Messenger',THREADS:'Threads'}[String(o.channel??'').toUpperCase()] ?? humanize(o.channel)}</span><span>{o.orders} {o.orders===1?'order':'orders'} · ৳{o.sales.toLocaleString()}</span></div>)}
        {isLoading ? <div className="space-y-2 p-4" aria-label="Loading"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div> : !data?.ordersToday?.length && <p className="p-5 text-center text-[13px] font-semibold text-muted-foreground">No orders today yet.</p>}
      </CardContent></Card>
    </div>
  </Shell>
}

function EntityPage({ channel }: { channel: 'MESSAGING' | 'PHONE_CALL' }) {
  const brandStyle = useChannelBrandStyle()
  const qc = useQueryClient(); const [q, setQ] = useState(''); const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState<ChannelEntity | null>(null)
  const [form, setForm] = useState<any>({ platform: channel==='MESSAGING' ? 'facebook' : undefined, isActive:true })
  const [deleteTarget,setDeleteTarget]=useState<ChannelEntity|null>(null)
  const { data, isLoading } = useQuery({ queryKey: ['channel-entities', channel], queryFn: () => channelEntitiesApi.entities(channel) })
  const save = useMutation({
    mutationFn: () => { const payload={platform:channel==='MESSAGING'?form.platform:undefined,name:form.name,username:form.username,link:form.link,phone:form.phone,address:form.address,note:form.note,logoUrl:form.logoUrl,isActive:form.isActive}; return edit ? channelEntitiesApi.updateEntity(edit.id, payload) : channelEntitiesApi.createEntity({ ...payload, channel }) },
    onSuccess: () => { toast.success('Saved'); setOpen(false); setEdit(null); qc.invalidateQueries({ queryKey: ['channel-entities', channel] }) }, onError: err })
  const del = useMutation({ mutationFn: (id: string) => channelEntitiesApi.deleteEntity(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['channel-entities', channel] }), onError: err })
  const rows = (data ?? []).filter(e => [e.name,e.platform,e.username,e.phone,e.address].filter(Boolean).join(' ').toLowerCase().includes(q.toLowerCase()))
  const isMsg = channel === 'MESSAGING'
  const valid = !!form.name?.trim() && (isMsg ? (form.platform==='whatsapp' ? !!form.phone?.trim() : !!(form.username?.trim()||form.link?.trim())) : !!form.phone?.trim())
  return <Shell title={isMsg ? 'Chat' : 'Phone Call'} icon={isMsg ? <MessageCircle className="h-5 w-5" /> : <Phone className="h-5 w-5" />}>
    <div className="mb-3 flex flex-wrap gap-3 text-[13px] text-muted-foreground">
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{data?.length ?? 0}</b>} {isMsg?'accounts':'call centers'}</span>
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{(data??[]).filter(e=>e.isActive).length}</b>} active</span>
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{(data??[]).filter(e=>!e.isActive).length}</b>} paused</span>
    </div>
    <div className="mb-3 flex gap-2">
      <div className="relative flex-1"><Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input autoComplete="off" name="channel-search" className="h-9 rounded-[4px] pl-8" placeholder="Search…" value={q} onChange={e => setQ(e.target.value)} /></div>
      <Button className="h-9 rounded-[4px]" onClick={() => { setEdit(null); setForm({ platform: isMsg?'facebook':undefined, isActive:true }); setOpen(true) }}>
        <Plus className="mr-1 h-4 w-4" />{isMsg ? 'Add account' : 'Add call center'}</Button>
    </div>
    <Card className="rounded-[4px] shadow-none"><CardContent className="p-0">
      <div className="flex items-center gap-2 border-b px-3 py-2"><h2 className="text-[13px] font-extrabold">{isMsg ? 'Accounts' : 'Call centers'}</h2>
        <span className="text-xs font-semibold text-muted-foreground">{isLoading ? <CountSkeleton /> : rows.length}</span></div>
      {isLoading && <div className="space-y-2 p-4" aria-label="Loading"><Skeleton className="h-9 w-full" /><Skeleton className="h-9 w-full" /></div>}
      {rows.map(e => <div key={e.id} className="flex min-h-[52px] items-center gap-2.5 border-b px-3 py-2 last:border-0 hover:bg-muted/40">
        <Avatar name={e.name} logoUrl={e.logoUrl} />
        <div className="min-w-0 flex-1"><div className="flex items-center gap-1 font-medium">{e.name}
          {e.link && <a href={e.link} target="_blank" rel="noreferrer" title="Visit"><ExternalLink className="h-3.5 w-3.5 text-muted-foreground" /></a>}</div>
          <div className="truncate text-xs text-muted-foreground">{[e.platform && (PLATFORM_LABELS[e.platform] ?? humanize(e.platform)), e.username && `@${e.username}`, e.phone, e.address].filter(Boolean).join(' · ')}</div></div>
        <Pill tone={e.isActive ? 'g' : 'a'}>{e.isActive ? 'Active' : 'Paused'}</Pill>
        <Button size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => { setEdit(e); setForm(e); setOpen(true) }}>Edit</Button>
        <Button size="sm" variant="ghost" className="rounded-[4px] h-8" onClick={() => setDeleteTarget(e)}><Trash2 className="h-4 w-4" /></Button>
      </div>)}
      {!isLoading && !rows.length && <p className="p-9 text-center text-[13px] font-semibold text-muted-foreground">{q ? `No ${isMsg ? 'accounts' : 'call centers'} match “${q}”.` : `No ${isMsg ? 'accounts' : 'call centers'} yet.`}</p>}
    </CardContent></Card>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent style={brandStyle} className="flex max-h-[90dvh] flex-col overflow-hidden rounded-[4px]">
      <DialogHeader className="shrink-0"><DialogTitle>{edit ? 'Edit' : 'Add'} {isMsg ? 'account' : 'call center'}</DialogTitle></DialogHeader>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {isMsg && <div><Label>Platform *</Label><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" options={PLATFORMS.map(p => ({ id: p, label: PLATFORM_LABELS[p] }))}
          value={form.platform} onChange={v => setForm({ ...form, platform: v, username:'', link:'', phone:'' })} /></div>}
        {[['name', isMsg?'Account name *':'Call center name *', isMsg?'e.g. EcoMate Facebook Page':'e.g. Dhaka Call Center'],
          ...(isMsg ? (form.platform==='whatsapp' ? [['phone','WhatsApp number *','e.g. +8801XXXXXXXXX']] : [['username','Username','e.g. ecomate.bd'],['link','Profile link','https://…']])
            : [['phone','Phone number *','e.g. +8801XXXXXXXXX'],['address','Address','Street, area, city'],['note','Note','Optional note']])].map(([k, label, ph]) =>
          <div key={k}><Label>{label}</Label><Input autoComplete="off" type={k==='phone'?'tel':k==='link'?'url':'text'} placeholder={ph} className="h-9 rounded-[4px]" value={form[k] ?? ''} onChange={e => setForm({ ...form, [k]: e.target.value })} /></div>)}
        {isMsg && form.platform!=='whatsapp' && <p className="text-xs text-muted-foreground">Username or profile link is required.</p>}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.isActive!==false} onChange={e=>setForm({...form,isActive:e.target.checked})} /> Active</label>
        <LogoField label={isMsg ? 'Profile picture' : 'Icon / picture'} value={form.logoUrl} onChange={v => setForm({ ...form, logoUrl: v })} />
      </div>
      <div className="flex shrink-0 gap-2 border-t pt-3">
        <Button variant="outline" className="h-9 flex-1 rounded-[4px]" onClick={() => { setOpen(false); setEdit(null) }}>Cancel</Button>
        <Button className="h-9 flex-1 rounded-[4px]" disabled={!valid || save.isPending} onClick={() => save.mutate()}>Save</Button>
      </div></DialogContent></Dialog>
    <ConfirmDialog open={!!deleteTarget} onOpenChange={v=>{if(!v)setDeleteTarget(null)}} destructive title={deleteTarget?`Delete ${deleteTarget.name}?`:'Delete?'} desc="This removes the channel entity. Past orders keep their history." confirmText="Delete" handleConfirm={()=>{if(deleteTarget)del.mutate(deleteTarget.id);setDeleteTarget(null)}} />
  </Shell>
}
export const MessagingPage = () => <EntityPage channel="MESSAGING" />
export const PhonePage = () => <EntityPage channel="PHONE_CALL" />

export function PosPage() {
  const brandStyle = useChannelBrandStyle()
  const qc = useQueryClient(); const [q, setQ] = useState(''); const [open, setOpen] = useState(false)
  const [sel, setSel] = useState<Showroom | null>(null); const [tab, setTab] = useState('Overview')
  const [form, setForm] = useState<any>({}); const [stockMode, setStockMode] = useState('new')
  const { data, isLoading } = useQuery({ queryKey: ['pos-showrooms'], queryFn: channelEntitiesApi.showrooms })
  const { data: warehouses } = useQuery({ queryKey: ['pos-warehouses'], queryFn: channelEntitiesApi.warehouses })
  const { data: candidates } = useQuery({ queryKey: ['pos-candidates'], queryFn: channelEntitiesApi.staffCandidates })
  const invalidate = () => { qc.invalidateQueries({ queryKey: ['pos-showrooms'] }); invalidateChannelCounts(qc) }
  const create = useMutation({ mutationFn: () => channelEntitiesApi.createShowroom({ ...form, warehouseId: stockMode === 'existing' ? form.warehouseId : undefined }),
    onSuccess: () => { toast.success('Showroom saved'); setOpen(false); invalidate() }, onError: err })
  const current = sel ? (data ?? []).find(s => s.id === sel.id) ?? sel : null
  const rows = (data ?? []).filter(s => s.name.toLowerCase().includes(q.toLowerCase()))
  return <Shell title="Point of Sale" icon={<Store className="h-5 w-5" />}>
    <div className="mb-3 flex flex-wrap gap-3 text-[13px] text-muted-foreground">
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{data?.length ?? 0}</b>} {(data?.length ?? 0)===1?'showroom':'showrooms'}</span>
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{(data??[]).filter(x=>(x as any).isOpenNow ?? x.isActive).length}</b>} open</span>
      <span>{isLoading ? <CountSkeleton /> : <b className="text-foreground">{(data??[]).reduce((a,x)=>a+x.ordersToday,0)}</b>} orders today</span>
    </div>
    <div className="mb-3 flex gap-2">
      <div className="relative flex-1"><Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input autoComplete="off" name="showroom-search" className="h-9 rounded-[4px] pl-8" placeholder="Search showrooms…" value={q} onChange={e => setQ(e.target.value)} /></div>
      <Button className="h-9 rounded-[4px]" onClick={() => { setForm({}); setOpen(true) }}><Plus className="mr-1 h-4 w-4" />Add showroom</Button>
      <Button className="h-9 rounded-[4px]" asChild><a href={getPosUrl()} target="_blank" rel="noopener noreferrer" title="Launch POS (opens in a new tab)">Launch POS<ExternalLink className="ml-1 h-4 w-4" aria-hidden /></a></Button>
    </div>
    <Card className="rounded-[4px] shadow-none"><CardContent className="p-0">
      <div className="flex items-center gap-2 border-b px-3 py-2"><h2 className="text-[13px] font-extrabold">Showrooms</h2>
        <span className="text-xs font-semibold text-muted-foreground">{isLoading ? <CountSkeleton /> : rows.length}</span></div>
      {isLoading && <div className="space-y-2 p-4" aria-label="Loading"><Skeleton className="h-9 w-full" /><Skeleton className="h-9 w-full" /></div>}
      {rows.map(s => <button key={s.id} onClick={() => { setSel(s); setTab('Overview') }} className="flex min-h-[52px] w-full items-center gap-2.5 border-b px-3 py-2 text-left last:border-0 hover:bg-muted/40">
        <Avatar name={s.name} logoUrl={s.logoUrl} />
        <span className="min-w-0 flex-1"><span className="block truncate font-medium">{s.name}</span>
          <span className="block text-xs text-muted-foreground">{[s.city, s.address].filter(Boolean).join(' · ') || '—'}</span></span>
        <span className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground md:block">{s.ordersToday} {s.ordersToday===1?'order':'orders'} today · {s.posStaff.length} staff · {s.posTerminals.filter(t => t.isActive).length} {s.posTerminals.filter(t => t.isActive).length===1?'terminal':'terminals'}</span>
        <Pill tone={((s as any).isOpenNow ?? s.isActive) ? 'g' : 'r'}>{((s as any).isOpenNow ?? s.isActive) ? 'Open' : 'Closed'}</Pill>
      </button>)}
      {!isLoading && !rows.length && <p className="p-9 text-center text-[13px] font-semibold text-muted-foreground">{q ? `No showrooms match “${q}”.` : 'No showrooms yet.'}</p>}
    </CardContent></Card>

    <Dialog open={open} onOpenChange={setOpen}><DialogContent style={brandStyle} className="flex max-h-[90dvh] flex-col overflow-hidden rounded-[4px]">
      <DialogHeader className="shrink-0"><DialogTitle>Add showroom</DialogTitle></DialogHeader>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {[['name','Showroom name *','e.g. Dhaka Flagship'],['city','City','e.g. Dhaka'],['address','Address','Street, area'],['phone','Phone','e.g. +8801XXXXXXXXX'],['hours','Hours','e.g. 10 AM – 10 PM']].map(([k, label, ph]) =>
          <div key={k}><Label>{label}</Label><Input autoComplete="off" type={k==='phone'?'tel':'text'} placeholder={ph} className="h-9 rounded-[4px]" value={form[k] ?? ''} onChange={e => setForm({ ...form, [k]: e.target.value })} /></div>)}
        <LogoField label="Logo" value={form.logoUrl} onChange={v => setForm({ ...form, logoUrl: v })} />
        <div><Label>Stock location</Label>
          <div className="flex gap-2">{[['new','New warehouse'],['existing','Existing warehouse']].map(([v, l]) =>
            <Button key={v} size="sm" variant={stockMode === v ? 'default' : 'outline'} className="h-8 rounded-[4px]" onClick={() => setStockMode(v)}>{l}</Button>)}</div>
          {stockMode === 'existing' && <div className="mt-2"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" placeholder="Select warehouse"
            options={(warehouses ?? []).map(w => ({ id: w.id, label: w.name, subLabel: w.type }))}
            value={form.warehouseId} onChange={v => setForm({ ...form, warehouseId: v })} /></div>}
        </div>
      </div>
      <div className="flex shrink-0 gap-2 border-t pt-3">
        <Button variant="outline" className="h-9 flex-1 rounded-[4px]" onClick={() => setOpen(false)}>Cancel</Button>
        <Button className="h-9 flex-1 rounded-[4px]" disabled={!form.name?.trim() || (stockMode==='existing' && !form.warehouseId) || create.isPending} onClick={() => create.mutate()}>Save showroom</Button>
      </div></DialogContent></Dialog>

    {current && <ShowroomModal s={current} tab={tab} setTab={setTab} close={() => setSel(null)} candidates={candidates ?? []} warehouses={warehouses ?? []} invalidate={invalidate} />}
  </Shell>
}

const POS_PERMISSIONS: [string, Record<PosRole, boolean>][] = [
  ['Sell / create order', { POS_ADMIN: true, POS_MANAGER: true, POS_CASHIER: true, POS_SALESMAN: true }],
  ['Take payment', { POS_ADMIN: true, POS_MANAGER: true, POS_CASHIER: true, POS_SALESMAN: false }],
  ['Give discount', { POS_ADMIN: true, POS_MANAGER: true, POS_CASHIER: false, POS_SALESMAN: false }],
  ['Day close', { POS_ADMIN: true, POS_MANAGER: true, POS_CASHIER: true, POS_SALESMAN: false }],
  ['Stock transfer', { POS_ADMIN: true, POS_MANAGER: true, POS_CASHIER: false, POS_SALESMAN: false }],
  ['Reports', { POS_ADMIN: true, POS_MANAGER: true, POS_CASHIER: false, POS_SALESMAN: false }],
  ['Manage staff', { POS_ADMIN: true, POS_MANAGER: false, POS_CASHIER: false, POS_SALESMAN: false }],
  ['Showroom settings', { POS_ADMIN: true, POS_MANAGER: false, POS_CASHIER: false, POS_SALESMAN: false }],
]
function RolesMatrix() {
  const roles = Object.keys(POS_ROLE_LABELS) as PosRole[]
  return <div className="overflow-x-auto rounded-[4px] border">
    <table className="w-full min-w-[620px] text-sm"><thead><tr className="border-b bg-muted/40 text-left">
      <th className="px-3 py-2 font-medium">Permission</th>
      <th className="px-2 py-2 text-center font-medium">Owner / Admin</th>
      {roles.map(r => <th key={r} className="px-2 py-2 text-center font-medium">{POS_ROLE_LABELS[r]}</th>)}
    </tr></thead><tbody>
      {POS_PERMISSIONS.map(([label, per]) => <tr key={label} className="border-b last:border-0">
        <td className="px-3 py-1.5">{label}</td>
        <td className="px-2 py-1.5 text-center"><Check className="mx-auto h-4 w-4 text-emerald-600 dark:text-emerald-400" /></td>
        {roles.map(r => <td key={r} className="px-2 py-1.5 text-center">{per[r]
          ? <Check className="mx-auto h-4 w-4 text-emerald-600 dark:text-emerald-400" /> : <Minus className="mx-auto h-4 w-4 text-muted-foreground" />}</td>)}
      </tr>)}
    </tbody></table>
  </div>
}
function terminalStatus(t: any, sessions: any[]) {
  const session = sessions.find((x: any) => x.terminalId === t.id)
  if (!t.lastSeenAt) return { label: 'Not paired', tone: 'n' as const, session }
  const mins = (Date.now() - new Date(t.lastSeenAt).getTime()) / 60000
  return mins <= 5
    ? { label: 'Online', tone: 'g' as const, session }
    : { label: `Offline · ${mins < 60 ? `${Math.round(mins)}m` : `${Math.round(mins / 60)}h`} ago`, tone: 'r' as const, session }
}

function ShowroomModal({ s, tab, setTab, close, candidates, warehouses, invalidate }: any) {
  const brandStyle = useChannelBrandStyle()
  const qc = useQueryClient()
  const [staffId, setStaffId] = useState(''); const [roles, setRoles] = useState<PosRole[]>(['POS_CASHIER'])
  const [term, setTerm] = useState<any>({})
  const today = new Date(); const isoDay=(d:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(d)
  const [from, setFrom] = useState(isoDay(new Date(today.getTime()-29*86400000))); const [to, setTo] = useState(isoDay(today))
  const [editOpen,setEditOpen]=useState(false); const [editForm,setEditForm]=useState<any>({}); const [confirmDelete,setConfirmDelete]=useState(false)
  // Any nested dialog open over this modal — the custom tab-bar X hides while
  // it is, so exactly one close affordance exists per stacking level.
  const [nestedOpen, setNestedOpen] = useState(false)
  const [repStaff, setRepStaff] = useState(''); const [repPay, setRepPay] = useState('')
  const [zDate, setZDate] = useState(isoDay(new Date())); const [closing, setClosing] = useState('')
  const [xferProduct, setXferProduct] = useState<any>(null); const [xferTo, setXferTo] = useState(''); const [xferQty, setXferQty] = useState('1')
  const tabs = ['Overview', 'Staff', 'Terminals', 'Reports', 'Orders', 'Activity']
  const { data: report } = useQuery({ queryKey: ['pos-report', s.id, from, to, repStaff, repPay],
    enabled: tab === 'Reports' || tab === 'Orders',
    queryFn: () => channelEntitiesApi.report(s.id, { ...(from ? { from } : {}), ...(to ? { to } : {}),
      ...(repStaff ? { staffId: repStaff } : {}), ...(repPay ? { payment: repPay } : {}) }) })
  const { data: z } = useQuery({ queryKey: ['pos-day-close', s.id, zDate], enabled: tab === 'Reports',
    queryFn: () => channelEntitiesApi.dayCloseReport(s.id, zDate || undefined) })
  // Unknown/unresolvable staff ids render a neutral '—' (never a plausible
  // "Staff member" that reads as a real person on money rows); DOM call sites
  // attach the raw id as a title tooltip via staffIdTitle.
  const staffName = (id: string) => { const c = candidates.find((x: any) => x.id === id); return c ? `${c.firstName} ${c.lastName}` : '—' }
  const staffIdTitle = (id: string) => (candidates.some((x: any) => x.id === id) ? undefined : id)
  const exportCsv = () => {
    const esc = (v: unknown) => `"${String(v ?? '').split('"').join('""')}"`
    const lines = [['Order', 'Date', 'Staff', 'Payment', 'Total'],
      ...(report?.rows ?? []).map(r => [r.displayId, fmtDateTime(r.createdAt), r.staffId ? staffName(r.staffId) : '', r.paymentMethods.join('+'), r.total]),
      [], ['Orders', report?.orders ?? 0], ['Sales', report?.sales ?? 0], ['Refunds', report?.refunds ?? 0]]
    const url = URL.createObjectURL(new Blob([lines.map(l => l.map(esc).join(',')).join('\n')], { type: 'text/csv' }))
    const a = document.createElement('a'); a.href = url; a.download = `${s.name}-report.csv`; a.click(); URL.revokeObjectURL(url)
  }
  const assign = useMutation({ mutationFn: () => channelEntitiesApi.assignStaff(s.id, staffId, roles),
    onSuccess: () => { toast.success('Staff assigned'); invalidate() }, onError: err })
  const addTerm = useMutation({ mutationFn: () => channelEntitiesApi.createTerminal(s.id, term),
    onSuccess: () => { toast.success('Terminal added'); setTerm({}); invalidate() }, onError: err })
  const dayClose = useMutation({ mutationFn: () => channelEntitiesApi.dayClose(s.id,
      { ...(zDate ? { date: zDate } : {}), ...(closing ? { closingBalance: Number(closing) } : {}) }),
    onSuccess: (r: any) => { toast.success(`Day closed — ${r.closedSessions} ${r.closedSessions===1?'session':'sessions'}`); invalidate()
      qc.invalidateQueries({ queryKey: ['pos-day-close', s.id] }) }, onError: err })
  const transfer = useMutation({ mutationFn: () => apiClient.post('/inventory/transfer', {
      productId: xferProduct.productId, ...(xferProduct.variantId ? { variantId: xferProduct.variantId } : {}),
      sourceLocation: s.id, destinationLocation: xferTo, quantity: Number(xferQty),
      idempotencyKey: `channels-${s.id}-${Date.now()}` }),
    onSuccess: () => { toast.success('Stock transferred'); setXferProduct(null); setXferQty('1') }, onError: err })
  const saveShowroom=useMutation({mutationFn:()=>channelEntitiesApi.updateShowroom(s.id,editForm),onSuccess:()=>{toast.success('Showroom saved');setEditOpen(false);invalidate()},onError:err})
  const closeShowroom=useMutation({mutationFn:()=>channelEntitiesApi.updateShowroom(s.id,{isActive:!s.isActive}),onSuccess:()=>{toast.success(s.isActive?'Showroom closed':'Showroom reopened');invalidate()},onError:err})
  const deleteShowroom=useMutation({mutationFn:()=>channelEntitiesApi.deleteShowroom(s.id),onSuccess:(r:any)=>{toast.success(r?.message??'Showroom deleted');invalidate();close()},onError:err})
  // Active terminals only — `pos.terminalsTotal` (overview card) and the
  // showroom row chip count the same population; a deactivated terminal is
  // not a working POS and must not make 1/1 read 1/2 here (count mismatch).
  const activeTerminals = s.posTerminals.filter((t: any) => t.isActive)
  const online = activeTerminals.filter((t: any) => terminalStatus(t, s.posSessions).label === 'Online').length
  const secT = (x: string) => <div className="mb-1.5 mt-3.5 text-xs font-extrabold uppercase tracking-[0.06em] text-muted-foreground first:mt-0">{x}</div>
  const kv = (k: string, v: any) => <div key={k} className="flex justify-between gap-3 border-b py-1.5 text-[13px] last:border-0">
    <span className="shrink-0 font-semibold text-muted-foreground">{k}</span>
    <span className="min-w-0 break-words text-right font-bold">{v}</span></div>
  return <Dialog open onOpenChange={v => !v && close()}>
    <DialogContent showCloseButton={false} style={brandStyle} className="h-[90dvh] w-[96vw] max-w-[1240px] overflow-hidden rounded-[4px] p-0">
    <div className="flex h-full min-h-0 max-md:flex-col">
      <aside className="w-[288px] shrink-0 overflow-y-auto border-r bg-muted/30 p-[18px] max-md:w-full max-md:border-b max-md:border-r-0">
        <div className="flex items-start gap-[11px]">
          <Avatar name={s.name} logoUrl={s.logoUrl} large />
          <div className="min-w-0 flex-1">
            <div className="text-[17px] font-extrabold leading-tight">{s.name}</div>
            <div className="mt-0.5 break-words text-[12.5px] text-muted-foreground">{[s.city, s.address].filter(Boolean).join(' · ') || '—'}</div>
          </div>
        </div>
        <div className="mt-2.5"><Pill tone={((s as any).isOpenNow ?? s.isActive) ? 'g' : 'r'}>{((s as any).isOpenNow ?? s.isActive) ? 'Open' : 'Closed'}</Pill></div>
        <div className="mt-3 grid grid-cols-2 gap-1.5">
          {[['Orders today', s.ordersToday], ['Sales today', `৳${s.salesToday.toLocaleString()}`],
            ['Staff', s.posStaff.length], ['Terminals online', `${online}/${activeTerminals.length}`]].map(([k, v]: any) =>
            <div key={k} className="rounded-[4px] border bg-background px-2.5 py-2">
              <div className="text-base font-extrabold leading-tight">{v}</div>
              <div className="text-[11px] font-semibold text-muted-foreground">{k}</div></div>)}
        </div>
        <div className="mt-2.5 rounded-[4px] border bg-background px-2.5 py-1">
          {[['Phone', s.phone ?? '—'], ['Hours', s.hours ?? '—'], ['Open sessions', s.posSessions.length]].map(([k, v]: any) =>
            <div key={k} className="flex items-baseline justify-between gap-3 border-b py-1.5 text-[12.5px] last:border-0">
              <span className="shrink-0 font-semibold text-muted-foreground">{k}</span>
              <span className="min-w-0 break-words text-right font-bold">{v}</span></div>)}
        </div>
        {!!s.posTerminals.some((t: any) => t.offlineQueueCount > 0) &&
          <div className="mt-3 rounded-[4px] bg-amber-500/15 px-[11px] py-[9px] text-[12.5px]">
            <b>Offline queue</b><br />{s.posTerminals.reduce((a: number, t: any) => a + (t.offlineQueueCount ?? 0), 0)} {s.posTerminals.reduce((a: number, t: any) => a + (t.offlineQueueCount ?? 0), 0)===1?'order':'orders'} waiting to sync</div>}
        <div className="mt-3 space-y-2">
          <Button size="sm" variant="outline" className="h-9 w-full rounded-[4px]" onClick={()=>{setEditForm(s);setEditOpen(true)}}>Edit showroom</Button>
          <Button size="sm" variant="outline" className="h-9 w-full rounded-[4px]" onClick={()=>closeShowroom.mutate()}>{s.isActive?'Close showroom':'Reopen showroom'}</Button>
          {!confirmDelete ? <Button size="sm" variant="ghost" className="h-9 w-full rounded-[4px] text-destructive" onClick={()=>setConfirmDelete(true)}>Delete showroom</Button>
          : <div className="rounded-[4px] border border-destructive/40 p-2 text-xs"><p className="mb-2">Delete <b>{s.name}</b>? Staff/terminal history is kept by closing instead.</p>
            <div className="flex gap-2"><Button size="sm" variant="destructive" className="h-8 flex-1 rounded-[4px]" onClick={()=>deleteShowroom.mutate()}>Delete</Button>
            <Button size="sm" variant="outline" className="h-8 flex-1 rounded-[4px]" onClick={()=>setConfirmDelete(false)}>Cancel</Button></div></div>}
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-1.5 border-b pl-3.5 pr-2.5">
          <nav className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto">
            {tabs.map(t => <button key={t} onClick={() => setTab(t)}
              className={`h-[42px] whitespace-nowrap border-b-2 px-3.5 text-[13.5px] font-bold ${tab === t ? 'border-primary-ink text-primary-ink' : 'border-transparent text-muted-foreground'}`}>{t}</button>)}
          </nav>
          {!nestedOpen && <button aria-label="Close showroom window" onClick={close}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] border text-muted-foreground hover:border-primary-ink hover:text-primary-ink"><X className="h-4 w-4" /></button>}
        </div>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4">
        {tab === 'Overview' && <div>
          {secT('Stock location')}
          {kv('Warehouse', `${s.name} (${s.type})`)}
          {secT('Stock transfer')}
          <div className="space-y-2">
            <ProductSkuCombobox selected={xferProduct} onSelect={setXferProduct} warehouseId={s.id} label="Product" placeholder="Search product / SKU…" />
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-52 flex-1"><Label>To showroom / warehouse</Label>
                <SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" placeholder="Select destination"
                  options={(warehouses ?? []).filter((w: any) => w.id !== s.id).map((w: any) => ({ id: w.id, label: w.name, subLabel: w.type }))}
                  value={xferTo} onChange={setXferTo} /></div>
              <div className="w-24"><Label>Qty</Label>
                <Input type="number" min="1" className="h-9 rounded-[4px]" value={xferQty} onChange={e => setXferQty(e.target.value)} /></div>
              <Button size="sm" className="h-9 rounded-[4px]" disabled={!xferProduct || !xferTo || Number(xferQty) < 1 || transfer.isPending}
                onClick={() => transfer.mutate()}>Transfer stock</Button>
            </div>
          </div>
        </div>}
        {tab === 'Staff' && <div className="space-y-3">
          {secT(`Staff with access · ${s.posStaff.length}`)}
          {s.posStaff.map((x: any) => <div key={x.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm">
            <span className="min-w-0 flex-1 truncate font-semibold">{x.user.firstName} {x.user.lastName}</span>
            {['superadmin', 'admin'].includes(x.user.role) ? <Pill tone="g">Full access</Pill>
              : x.roles.map((r: PosRole) => <span key={r} className="rounded-[2px] border bg-muted/50 px-[7px] py-0.5 text-[11px] font-bold">{POS_ROLE_LABELS[r]}</span>)}
            <Button size="sm" variant="ghost" className="h-8 rounded-[4px]" onClick={() => channelEntitiesApi.removeStaff(s.id, x.userId).then(invalidate)}>Remove</Button></div>)}
          {!s.posStaff.length && <p className="text-sm text-muted-foreground">No staff assigned yet.</p>}
          {secT('Assign staff')}
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-56 flex-1"><Label>Staff</Label><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" placeholder="Select staff"
              options={candidates.map((c: any) => ({ id: c.id, label: `${c.firstName} ${c.lastName}`, subLabel: c.email }))}
              value={staffId} onChange={setStaffId} /></div>
            {(Object.keys(POS_ROLE_LABELS) as PosRole[]).map(r =>
              <Button key={r} size="sm" variant={roles.includes(r) ? 'default' : 'outline'} className="h-8 rounded-[4px]"
                onClick={() => setRoles(roles.includes(r) ? roles.filter(x => x !== r) : [...roles, r])}>{POS_ROLE_LABELS[r]}</Button>)}
            <Button size="sm" className="h-8 rounded-[4px]" disabled={!staffId || !roles.length} onClick={() => assign.mutate()}>Assign</Button>
          </div>
          {secT('POS roles & permissions')}
          <RolesMatrix />
        </div>}
        {tab === 'Terminals' && <div className="space-y-3">
          {secT('Sales counters · Terminals')}
          {s.posTerminals.map((t: any) => { const st = terminalStatus(t, s.posSessions); return (
            <div key={t.id} className="border-b py-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-semibold">{t.name}</span>
                <Pill tone={st.tone}>{st.label}</Pill>
                {!!t.offlineQueueCount && <Pill tone="a">{t.offlineQueueCount} queued</Pill>}
                <Button size="sm" variant="ghost" className="h-8 rounded-[4px]" onClick={() => channelEntitiesApi.deleteTerminal(s.id, t.id).then(invalidate)}><Trash2 className="h-4 w-4" /></Button>
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {[t.device, t.shift && `Shift ${t.shift}`,
                  st.session ? `Cashier: ${staffName(st.session.cashierId)} · since ${fmtDateTime(st.session.openedAt)}` : 'No open session',
                  t.lastSeenAt ? `Last seen ${fmtDateTime(t.lastSeenAt)}` : 'POS app not paired yet — status appears after first heartbeat',
                ].filter(Boolean).join(' · ')}
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                {[['Printer', t.printer], ['Cash drawer', t.cashDrawer], ['Scanner', t.barcodeScanner], ['Card machine', t.cardMachine]]
                  .map(([k, v]: any) => <span key={k} className="rounded-[2px] border bg-muted/50 px-[7px] py-0.5 text-[11px] font-bold">
                    {k}: {v || 'not set'}</span>)}
                <span className="rounded-[2px] border bg-muted/50 px-[7px] py-0.5 text-[11px] font-bold">Offline selling: {t.offlineSelling ? 'on' : 'off'}</span>
              </div>
            </div>) })}
          {!s.posTerminals.length && <p className="text-sm text-muted-foreground">No counters yet.</p>}
          {secT('Add counter')}
          <div className="grid gap-2 sm:grid-cols-3">
            {[['name', 'Counter name'], ['device', 'Device'], ['printer', 'Receipt printer'], ['cashDrawer', 'Cash drawer'],
              ['barcodeScanner', 'Barcode scanner'], ['cardMachine', 'Card machine'], ['shift', 'Shift']].map(([k, label]) =>
              <div key={k}><Label>{label}</Label><Input className="h-9 rounded-[4px]" value={term[k] ?? ''} onChange={e => setTerm({ ...term, [k]: e.target.value })} /></div>)}
          </div>
          <Button size="sm" className="h-8 rounded-[4px]" disabled={!term.name} onClick={() => addTerm.mutate()}>Add terminal</Button>
        </div>}
        {tab === 'Reports' && <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label>From</Label><Input type="date" lang="en-GB" className="h-9 w-40 rounded-[4px]" value={from} onChange={e => setFrom(e.target.value)} /><div className="mt-0.5 text-[11px] text-muted-foreground">{fmtDate(from)}</div></div>
            <div><Label>To</Label><Input type="date" lang="en-GB" className="h-9 w-40 rounded-[4px]" value={to} onChange={e => setTo(e.target.value)} /><div className="mt-0.5 text-[11px] text-muted-foreground">{fmtDate(to)}</div></div>
            <div className="min-w-48"><Label>Staff</Label><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" placeholder="All staff"
              options={[{ id: '', label: 'All staff' }, ...candidates.map((c: any) => ({ id: c.id, label: `${c.firstName} ${c.lastName}`, subLabel: c.email }))]}
              value={repStaff} onChange={setRepStaff} /></div>
            <div className="min-w-40"><Label>Payment</Label><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" placeholder="All payments"
              options={['', 'cash', 'bkash', 'nagad', 'rocket', 'card', 'bank'].map(v => ({ id: v, label: v || 'All payments' }))}
              value={repPay} onChange={setRepPay} /></div>
            <Button size="sm" variant="outline" className="h-9 rounded-[4px]" disabled={!report?.rows.length} title={!report?.rows.length?'No report rows in this date range':undefined} onClick={exportCsv}>
              <Download className="mr-1 h-4 w-4" />Export CSV</Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-4">
            {[['Orders', report?.orders ?? 0], ['Sales', `৳${(report?.sales ?? 0).toLocaleString()}`],
              ['Avg order', `৳${Math.round(report?.avgOrder ?? 0).toLocaleString()}`],
              ['Refunds', `৳${(report?.refunds ?? 0).toLocaleString()} (${report?.refundCount ?? 0})`]].map(([k, v]: any) =>
              <div key={k} className="rounded-[4px] border p-3"><div className="text-xs text-muted-foreground">{k}</div><div className="font-bold">{v}</div></div>)}
          </div>
          {!!report?.byDay.length && <div>{secT('By day')}
            {report.byDay.map(d => <div key={d.date} className="flex justify-between border-b py-1 text-sm">
              <span className="min-w-0 break-words">{fmtDate(d.date)}</span><span>{d.orders} {d.orders===1?'order':'orders'}</span><span>৳{d.sales.toLocaleString()}</span></div>)}</div>}
          {!!report?.byStaff.length && <div>{secT('By staff')}
            {report.byStaff.map(x => <div key={x.staffId} className="flex justify-between border-b py-1 text-sm">
              <span title={staffIdTitle(x.staffId)}>{x.staffId === 'unknown' ? '—' : staffName(x.staffId)}</span><span>{x.orders} {x.orders===1?'order':'orders'}</span><span>৳{x.sales.toLocaleString()}</span></div>)}</div>}
          {secT('Day close · Z report')}
          <div className="flex flex-wrap items-end gap-2">
            <div><Label>Date</Label><Input type="date" lang="en-GB" className="h-9 w-40 rounded-[4px]" value={zDate} onChange={e => setZDate(e.target.value)} /><div className="mt-0.5 text-[11px] text-muted-foreground">{fmtDate(zDate)}</div></div>
            <div><Label>Counted cash (optional)</Label><Input type="number" className="h-9 w-40 rounded-[4px]" value={closing} onChange={e => setClosing(e.target.value)} /></div>
            <Button size="sm" className="h-9 rounded-[4px]" disabled={!z?.openSessions || dayClose.isPending} title={!z?.openSessions?'No open POS sessions on this date':undefined} onClick={() => dayClose.mutate()}>
              Close day{z?.openSessions ? ` (${z.openSessions} open)` : ''}</Button>
            {!report?.rows.length && <span className="text-xs text-muted-foreground">Export unavailable: no rows in range.</span>}
            {!z?.openSessions && <span className="text-xs text-muted-foreground">Day close unavailable: no open sessions.</span>}
          </div>
          {z && <div>
            {kv('Orders', z.orders)}{kv('Sales', `৳${z.sales.toLocaleString()}`)}
            {z.byPayment.map(p => kv(`Payment · ${p.method}`, `৳${p.amount.toLocaleString()}`))}
            {kv('Refunds', `৳${z.refunds.toLocaleString()} (${z.refundCount})`)}
            {kv('Opening balance', `৳${z.openingBalance.toLocaleString()}`)}
            {kv('Expected cash', `৳${z.expectedCash.toLocaleString()}`)}
            {z.sessions.map(x => <div key={x.id} className="flex flex-wrap justify-between gap-2 border-b py-1 text-sm last:border-0">
              <span title={staffIdTitle(x.cashierId)}>{staffName(x.cashierId)} · {fmtDateTime(x.openedAt)}{x.closedAt ? ` – ${fmtDateTime(x.closedAt)}` : ''}</span>
              <Pill tone={x.status === 'open' ? 'a' : 'g'}>{x.status}</Pill>
              <span>expected ৳{(x.expectedBalance ?? x.openingBalance).toLocaleString()}</span></div>)}
            {!z.sessions.length && <p className="text-sm text-muted-foreground">No POS sessions this day.</p>}
          </div>}
        </div>}
        {tab === 'Orders' && <div>
          {secT('Showroom orders')}
          {(report?.rows ?? []).map(r => <div key={r.id} className="flex flex-wrap justify-between gap-2 border-b py-1.5 text-sm last:border-0">
            <span className="font-semibold">#{r.displayId}</span>
            <span className="text-muted-foreground">{fmtDateTime(r.createdAt)}</span>
            <span className="text-muted-foreground" title={r.staffId ? staffIdTitle(r.staffId) : undefined}>{r.staffId ? staffName(r.staffId) : '—'}</span>
            <span className="text-muted-foreground">{r.paymentMethods.join(', ') || '—'}</span>
            <span className="font-bold">৳{r.total.toLocaleString()}</span></div>)}
          {!report?.rows.length && <p className="text-sm text-muted-foreground">No orders yet.</p>}
        </div>}
        {tab === 'Activity' && <div>
          {secT('Recent POS sessions & events')}
          {s.posSessions.map((x: any) => <div key={x.id} className="flex gap-2.5 border-b py-[7px] text-sm last:border-0">
            <i className="mt-1.5 h-[9px] w-[9px] shrink-0 rounded-full bg-emerald-500" />
            <span title={staffIdTitle(x.cashierId)}><span className="block font-semibold">Session open — {staffName(x.cashierId)}</span>
            <span className="block text-[11.5px] text-muted-foreground">Since {fmtDateTime(x.openedAt)}{x.terminalId ? '' : ' · counter not recorded'}</span></span></div>)}
          {s.posTerminals.map((t: any) => { const st = terminalStatus(t, s.posSessions); return (
            <div key={t.id} className="flex gap-2.5 border-b py-[7px] text-sm last:border-0">
              <i className={`mt-1.5 h-[9px] w-[9px] shrink-0 rounded-full ${st.label === 'Online' ? 'bg-emerald-500' : st.label === 'Not paired' ? 'bg-muted-foreground' : 'bg-destructive'}`} />
              <span><span className="block font-semibold">{t.name} — {st.label}</span>
              <span className="block text-[11.5px] text-muted-foreground">{t.lastSeenAt ? `Last heartbeat ${fmtDateTime(t.lastSeenAt)}` : 'No heartbeat yet'} · queue {t.offlineQueueCount ?? 0}</span></span></div>) })}
          {!s.posSessions.length && !s.posTerminals.length && <p className="text-sm text-muted-foreground">No activity yet.</p>}
        </div>}
        </div>
      </div>
    </div>
    </DialogContent>
    <Dialog open={editOpen} onOpenChange={v => { setEditOpen(v); setNestedOpen(v) }}><DialogContent style={brandStyle} className="flex max-h-[90dvh] flex-col overflow-hidden rounded-[4px]">
      <DialogHeader className="shrink-0"><DialogTitle>Edit showroom</DialogTitle></DialogHeader>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {[['name','Showroom name *','e.g. Dhaka Flagship'],['city','City','e.g. Dhaka'],['address','Address','Street, area'],['phone','Phone','e.g. +8801XXXXXXXXX'],['hours','Hours','e.g. 10 AM – 10 PM']].map(([k,label,ph])=>
          <div key={k}><Label>{label}</Label><Input autoComplete="off" placeholder={ph} className="h-9 rounded-[4px]" value={editForm[k]??''} onChange={e=>setEditForm({...editForm,[k]:e.target.value})} /></div>)}
        <LogoField label="Logo" value={editForm.logoUrl} onChange={v=>setEditForm({...editForm,logoUrl:v})} />
      </div>
      <div className="flex shrink-0 gap-2 border-t pt-3">
        <Button variant="outline" className="h-9 flex-1 rounded-[4px]" onClick={() => setEditOpen(false)}>Cancel</Button>
        <Button className="h-9 flex-1 rounded-[4px]" disabled={!editForm.name?.trim()||saveShowroom.isPending} onClick={()=>saveShowroom.mutate()}>Save showroom</Button>
      </div></DialogContent></Dialog>
  </Dialog>
}
