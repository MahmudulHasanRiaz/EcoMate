import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ExternalLink, Globe, MessageCircle, Phone, Plus, Search, Store, Trash2 } from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { channelEntitiesApi, POS_ROLE_LABELS, type ChannelEntity, type PosRole, type Showroom } from './entities-api'

const PLATFORMS = ['facebook','instagram','whatsapp','tiktok','telegram','threads']
const err = (e: any) => toast.error(e?.response?.data?.message ?? 'Failed')
function Shell({ title, icon, children }: any) {
  return (<><Header fixed><div className="flex items-center gap-2">{icon}<h1 className="font-semibold">{title}</h1></div>
    <div className="ml-auto flex items-center gap-2"><ThemeSwitch /><ProfileDropdown /></div></Header>
    <Main><div className="mx-auto w-full max-w-[1560px]">{children}</div></Main></>)
}
function Avatar({ name, logoUrl }: { name: string; logoUrl?: string | null }) {
  return logoUrl
    ? <img src={logoUrl} alt="" className="h-9 w-9 rounded-full object-cover" />
    : <span className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">{name.slice(0,1).toUpperCase()}</span>
}

export function ChannelsOverviewPage() {
  const { data } = useQuery({ queryKey: ['channels-overview'], queryFn: channelEntitiesApi.overview })
  const cards = [
    { title: 'Website', to: '/op/channels/website', icon: <Globe className="h-5 w-5" />, count: data?.website.total ?? 0, sub: `${data?.website.connected ?? 0} connected${data?.website.problems ? ` · ${data.website.problems} problem` : ''}` },
    { title: 'Point of Sale', to: '/op/channels/pos', icon: <Store className="h-5 w-5" />, count: data?.pos.showrooms ?? 0, sub: 'showrooms' },
    { title: 'Messaging', to: '/op/channels/messaging', icon: <MessageCircle className="h-5 w-5" />, count: data?.messaging.entities ?? 0, sub: 'accounts' },
    { title: 'Phone Call', to: '/op/channels/phone', icon: <Phone className="h-5 w-5" />, count: data?.phone.entities ?? 0, sub: 'call centers' },
  ]
  return <Shell title="Sales Channels" icon={<Store className="h-5 w-5" />}>
    {!!data?.website.problems && <div className="mb-3 rounded-[4px] border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
      {data.website.problems} website store problem — <Link className="underline" to={"/op/channels/website" as any}>view</Link></div>}
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {cards.map(c => <Link key={c.title} to={c.to as any}><Card className="rounded-[4px] hover:border-primary"><CardContent className="p-4">
        <div className="flex items-center gap-2 text-sm font-medium">{c.icon}{c.title}</div>
        <div className="mt-2 text-2xl font-semibold">{c.count}</div>
        <div className="text-xs text-muted-foreground">{c.sub}</div></CardContent></Card></Link>)}
    </div>
    <Card className="mt-3 rounded-[4px]"><CardContent className="p-4">
      <div className="mb-2 text-sm font-medium">Orders today by channel</div>
      {(data?.ordersToday ?? []).map(o => <div key={o.channel ?? 'none'} className="flex justify-between py-1 text-sm">
        <span>{o.channel ?? '—'}</span><span>{o.orders} orders · ৳{o.sales.toLocaleString()}</span></div>)}
      {!data?.ordersToday?.length && <p className="text-sm text-muted-foreground">No orders today yet.</p>}
      <p className="mt-2 text-xs text-muted-foreground">Entities are selectable by name when creating an order; optional stays optional.</p>
    </CardContent></Card>
  </Shell>
}

function EntityPage({ channel }: { channel: 'MESSAGING' | 'PHONE_CALL' }) {
  const qc = useQueryClient(); const [q, setQ] = useState(''); const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState<ChannelEntity | null>(null)
  const [form, setForm] = useState<any>({ platform: 'facebook' })
  const { data } = useQuery({ queryKey: ['channel-entities', channel], queryFn: () => channelEntitiesApi.entities(channel) })
  const save = useMutation({
    mutationFn: () => edit ? channelEntitiesApi.updateEntity(edit.id, form) : channelEntitiesApi.createEntity({ ...form, channel }),
    onSuccess: () => { toast.success('Saved'); setOpen(false); setEdit(null); qc.invalidateQueries({ queryKey: ['channel-entities', channel] }) }, onError: err })
  const del = useMutation({ mutationFn: (id: string) => channelEntitiesApi.deleteEntity(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['channel-entities', channel] }), onError: err })
  const rows = (data ?? []).filter(e => e.name.toLowerCase().includes(q.toLowerCase()))
  const isMsg = channel === 'MESSAGING'
  return <Shell title={isMsg ? 'Messaging' : 'Phone Call'} icon={isMsg ? <MessageCircle className="h-5 w-5" /> : <Phone className="h-5 w-5" />}>
    <div className="mb-3 flex gap-2">
      <div className="relative flex-1"><Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input className="h-9 rounded-[4px] pl-8" placeholder="Search…" value={q} onChange={e => setQ(e.target.value)} /></div>
      <Button className="h-9 rounded-[4px]" onClick={() => { setEdit(null); setForm({ platform: 'facebook' }); setOpen(true) }}>
        <Plus className="mr-1 h-4 w-4" />{isMsg ? 'Add account' : 'Add call center'}</Button>
    </div>
    <Card className="rounded-[4px]"><CardContent className="p-0">
      {rows.map(e => <div key={e.id} className="flex items-center gap-3 border-b px-3 py-2 last:border-0">
        <Avatar name={e.name} logoUrl={e.logoUrl} />
        <div className="min-w-0 flex-1"><div className="flex items-center gap-1 font-medium">{e.name}
          {e.link && <a href={e.link} target="_blank" rel="noreferrer" title="Visit"><ExternalLink className="h-3.5 w-3.5 text-muted-foreground" /></a>}</div>
          <div className="truncate text-xs text-muted-foreground">{[e.platform, e.username && `@${e.username}`, e.phone, e.address].filter(Boolean).join(' · ')}</div></div>
        <Badge variant={e.isActive ? 'default' : 'secondary'}>{e.isActive ? 'Active' : 'Paused'}</Badge>
        <Button size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => { setEdit(e); setForm(e); setOpen(true) }}>Edit</Button>
        <Button size="sm" variant="ghost" className="h-8" onClick={() => del.mutate(e.id)}><Trash2 className="h-4 w-4" /></Button>
      </div>)}
      {!rows.length && <p className="p-4 text-sm text-muted-foreground">Nothing here yet.</p>}
    </CardContent></Card>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="rounded-[6px]">
      <DialogHeader><DialogTitle>{edit ? 'Edit' : 'Add'} {isMsg ? 'account' : 'call center'}</DialogTitle></DialogHeader>
      <div className="space-y-3">
        {isMsg && <div><Label>Platform</Label><SearchableSelect options={PLATFORMS.map(p => ({ id: p, label: p }))}
          value={form.platform} onChange={v => setForm({ ...form, platform: v })} /></div>}
        {[['name','Name'], ...(isMsg ? [['username','Username'],['link','Link'],['phone','Number']] : [['phone','Phone number'],['address','Address'],['note','Note']]), ['logoUrl','Logo / profile picture URL']].map(([k, label]) =>
          <div key={k}><Label>{label}</Label><Input className="h-9 rounded-[4px]" value={form[k] ?? ''} onChange={e => setForm({ ...form, [k]: e.target.value })} /></div>)}
        <Button className="h-9 w-full rounded-[4px]" disabled={!form.name || save.isPending} onClick={() => save.mutate()}>Save</Button>
      </div></DialogContent></Dialog>
  </Shell>
}
export const MessagingPage = () => <EntityPage channel="MESSAGING" />
export const PhonePage = () => <EntityPage channel="PHONE_CALL" />

export function PosPage() {
  const qc = useQueryClient(); const [q, setQ] = useState(''); const [open, setOpen] = useState(false)
  const [sel, setSel] = useState<Showroom | null>(null); const [tab, setTab] = useState('Overview')
  const [form, setForm] = useState<any>({}); const [stockMode, setStockMode] = useState('new')
  const { data } = useQuery({ queryKey: ['pos-showrooms'], queryFn: channelEntitiesApi.showrooms })
  const { data: warehouses } = useQuery({ queryKey: ['pos-warehouses'], queryFn: channelEntitiesApi.warehouses })
  const { data: candidates } = useQuery({ queryKey: ['pos-candidates'], queryFn: channelEntitiesApi.staffCandidates })
  const invalidate = () => qc.invalidateQueries({ queryKey: ['pos-showrooms'] })
  const create = useMutation({ mutationFn: () => channelEntitiesApi.createShowroom({ ...form, warehouseId: stockMode === 'existing' ? form.warehouseId : undefined }),
    onSuccess: () => { toast.success('Showroom saved'); setOpen(false); invalidate() }, onError: err })
  const current = sel ? (data ?? []).find(s => s.id === sel.id) ?? sel : null
  const rows = (data ?? []).filter(s => s.name.toLowerCase().includes(q.toLowerCase()))
  return <Shell title="Point of Sale" icon={<Store className="h-5 w-5" />}>
    <div className="mb-3 flex gap-2">
      <div className="relative flex-1"><Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input className="h-9 rounded-[4px] pl-8" placeholder="Search showrooms…" value={q} onChange={e => setQ(e.target.value)} /></div>
      <Button className="h-9 rounded-[4px]" onClick={() => { setForm({}); setOpen(true) }}><Plus className="mr-1 h-4 w-4" />Add showroom</Button>
    </div>
    <Card className="rounded-[4px]"><CardContent className="p-0">
      {rows.map(s => <button key={s.id} onClick={() => { setSel(s); setTab('Overview') }} className="flex w-full items-center gap-3 border-b px-3 py-2 text-left last:border-0 hover:bg-muted/40">
        <Avatar name={s.name} logoUrl={s.logoUrl} />
        <span className="flex-1"><span className="font-medium">{s.name}</span>
          <span className="block text-xs text-muted-foreground">{[s.city, s.address].filter(Boolean).join(' · ') || '—'}</span></span>
        <span className="hidden text-xs text-muted-foreground md:block">{s.ordersToday} orders today · {s.posStaff.length} staff · {s.posTerminals.filter(t => t.isActive).length} terminals</span>
        <Badge variant={s.isActive ? 'default' : 'secondary'}>{s.isActive ? 'Open' : 'Closed'}</Badge>
      </button>)}
      {!rows.length && <p className="p-4 text-sm text-muted-foreground">No showrooms yet.</p>}
    </CardContent></Card>

    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="rounded-[6px]">
      <DialogHeader><DialogTitle>Add showroom</DialogTitle></DialogHeader>
      <div className="space-y-3">
        {[['name','Name'],['city','City'],['address','Address'],['phone','Phone'],['hours','Hours'],['logoUrl','Logo URL']].map(([k, label]) =>
          <div key={k}><Label>{label}</Label><Input className="h-9 rounded-[4px]" value={form[k] ?? ''} onChange={e => setForm({ ...form, [k]: e.target.value })} /></div>)}
        <div><Label>Stock location</Label>
          <div className="flex gap-2">{[['new','New warehouse'],['existing','Existing warehouse']].map(([v, l]) =>
            <Button key={v} size="sm" variant={stockMode === v ? 'default' : 'outline'} className="h-8 rounded-[4px]" onClick={() => setStockMode(v)}>{l}</Button>)}</div>
          {stockMode === 'existing' && <div className="mt-2"><SearchableSelect placeholder="Select warehouse"
            options={(warehouses ?? []).map(w => ({ id: w.id, label: w.name, subLabel: w.type }))}
            value={form.warehouseId} onChange={v => setForm({ ...form, warehouseId: v })} /></div>}
        </div>
        <Button className="h-9 w-full rounded-[4px]" disabled={!form.name || create.isPending} onClick={() => create.mutate()}>Save showroom</Button>
      </div></DialogContent></Dialog>

    {current && <ShowroomModal s={current} tab={tab} setTab={setTab} close={() => setSel(null)} candidates={candidates ?? []} invalidate={invalidate} />}
  </Shell>
}

function ShowroomModal({ s, tab, setTab, close, candidates, invalidate }: any) {
  const [staffId, setStaffId] = useState(''); const [roles, setRoles] = useState<PosRole[]>(['POS_CASHIER'])
  const [term, setTerm] = useState<any>({}); const [from, setFrom] = useState(''); const [to, setTo] = useState('')
  const { data: report } = useQuery({ queryKey: ['pos-report', s.id, from, to], enabled: tab === 'Reports',
    queryFn: () => channelEntitiesApi.report(s.id, { ...(from ? { from } : {}), ...(to ? { to } : {}) }) })
  const assign = useMutation({ mutationFn: () => channelEntitiesApi.assignStaff(s.id, staffId, roles),
    onSuccess: () => { toast.success('Staff assigned'); invalidate() }, onError: err })
  const addTerm = useMutation({ mutationFn: () => channelEntitiesApi.createTerminal(s.id, term),
    onSuccess: () => { toast.success('Terminal added'); setTerm({}); invalidate() }, onError: err })
  return <Dialog open onOpenChange={v => !v && close()}><DialogContent className="h-[90dvh] w-[94vw] max-w-[1240px] overflow-y-auto rounded-[6px]">
    <DialogHeader><DialogTitle className="flex items-center gap-2"><Avatar name={s.name} logoUrl={s.logoUrl} />{s.name}</DialogTitle></DialogHeader>
    <div className="flex flex-wrap gap-1">{['Overview','Staff','Terminals','Reports'].map(t =>
      <Button key={t} size="sm" variant={tab === t ? 'default' : 'outline'} className="h-8 rounded-[4px]" onClick={() => setTab(t)}>{t}</Button>)}</div>
    {tab === 'Overview' && <div className="grid gap-2 text-sm sm:grid-cols-3">
      {[['Orders today', s.ordersToday],['Sales today', `৳${s.salesToday.toLocaleString()}`],['Staff', s.posStaff.length],
        ['Terminals', s.posTerminals.length],['Open sessions', s.posSessions.length],['City', s.city ?? '—'],
        ['Address', s.address ?? '—'],['Phone', s.phone ?? '—'],['Hours', s.hours ?? '—']].map(([k, v]: any) =>
        <div key={k} className="rounded-[4px] border p-3"><div className="text-xs text-muted-foreground">{k}</div><div className="font-medium">{v}</div></div>)}
    </div>}
    {tab === 'Staff' && <div className="space-y-3">
      {s.posStaff.map((x: any) => <div key={x.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm">
        <span className="flex-1 font-medium">{x.user.firstName} {x.user.lastName}</span>
        {['superadmin','admin'].includes(x.user.role) ? <Badge>Full access</Badge> : x.roles.map((r: PosRole) => <Badge key={r} variant="secondary">{POS_ROLE_LABELS[r]}</Badge>)}
        <Button size="sm" variant="ghost" onClick={() => channelEntitiesApi.removeStaff(s.id, x.userId).then(invalidate)}>Remove</Button></div>)}
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-56 flex-1"><Label>Assign staff</Label><SearchableSelect placeholder="Select staff"
          options={candidates.map((c: any) => ({ id: c.id, label: `${c.firstName} ${c.lastName}`, subLabel: c.email }))}
          value={staffId} onChange={setStaffId} /></div>
        {(Object.keys(POS_ROLE_LABELS) as PosRole[]).map(r =>
          <Button key={r} size="sm" variant={roles.includes(r) ? 'default' : 'outline'} className="h-8 rounded-[4px]"
            onClick={() => setRoles(roles.includes(r) ? roles.filter(x => x !== r) : [...roles, r])}>{POS_ROLE_LABELS[r]}</Button>)}
        <Button size="sm" className="h-8 rounded-[4px]" disabled={!staffId || !roles.length} onClick={() => assign.mutate()}>Assign</Button>
      </div>
      <p className="text-xs text-muted-foreground">Owner/Admin get full access. Multiple POS roles can be given together.</p>
    </div>}
    {tab === 'Terminals' && <div className="space-y-3">
      {s.posTerminals.map((t: any) => <div key={t.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm">
        <span className="flex-1 font-medium">{t.name}</span>
        <span className="text-xs text-muted-foreground">{[t.printer, t.cashDrawer, t.barcodeScanner, t.cardMachine].filter(Boolean).join(' · ')}</span>
        <Badge variant={t.isActive ? 'default' : 'secondary'}>{t.isActive ? 'Active' : 'Off'}</Badge>
        <Button size="sm" variant="ghost" onClick={() => channelEntitiesApi.deleteTerminal(s.id, t.id).then(invalidate)}><Trash2 className="h-4 w-4" /></Button></div>)}
      <div className="grid gap-2 sm:grid-cols-3">
        {[['name','Counter name'],['device','Device'],['printer','Receipt printer'],['cashDrawer','Cash drawer'],['barcodeScanner','Barcode scanner'],['cardMachine','Card machine'],['shift','Shift']].map(([k, label]) =>
          <div key={k}><Label>{label}</Label><Input className="h-9 rounded-[4px]" value={term[k] ?? ''} onChange={e => setTerm({ ...term, [k]: e.target.value })} /></div>)}
      </div>
      <Button size="sm" className="h-8 rounded-[4px]" disabled={!term.name} onClick={() => addTerm.mutate()}>Add terminal</Button>
      <p className="text-xs text-muted-foreground">Any cashier can sit at any counter; sessions track who sold.</p>
    </div>}
    {tab === 'Reports' && <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Input type="date" className="h-9 w-44 rounded-[4px]" value={from} onChange={e => setFrom(e.target.value)} />
        <Input type="date" className="h-9 w-44 rounded-[4px]" value={to} onChange={e => setTo(e.target.value)} />
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {[['Orders', report?.orders ?? 0],['Sales', `৳${(report?.sales ?? 0).toLocaleString()}`],['Avg order', `৳${Math.round(report?.avgOrder ?? 0).toLocaleString()}`]].map(([k, v]: any) =>
          <div key={k} className="rounded-[4px] border p-3"><div className="text-xs text-muted-foreground">{k}</div><div className="font-medium">{v}</div></div>)}
      </div>
      {(report?.rows ?? []).slice(0, 50).map(r => <div key={r.id} className="flex justify-between border-b py-1 text-sm">
        <span>#{r.displayId}</span><span>{new Date(r.createdAt).toLocaleString()}</span><span>৳{r.total.toLocaleString()}</span></div>)}
    </div>}
  </DialogContent></Dialog>
}
