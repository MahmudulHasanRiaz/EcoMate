import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ExternalLink, Globe, Plus, Search } from 'lucide-react'
import { healthTone, storesApi, type StoreResponse } from './api'
import { STORES_KEYS, useStores } from './hooks'
import { StoreConnectDialog } from './store-connect-dialog'
import { StoreReconnectDialog } from './store-reconnect-dialog'
import { ChannelStoreDetail } from './store-detail'
import { SyncCenter } from './sync-center'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'

const isProblem = (s: StoreResponse) => s.status !== 'CONNECTED' || s.healthState === 'ERROR' || s.healthState === 'ATTENTION_REQUIRED' || !s.autoSyncEnabled
const problemLabel = (s: StoreResponse) =>
  s.status === 'DISCONNECTED' ? 'Disconnected' : s.status !== 'CONNECTED' ? String(s.status).split('_').join(' ')
  : !s.autoSyncEnabled ? 'Sync off' : s.healthState === 'ERROR' ? 'Sync error' : 'Needs attention'

export function ChannelsStores() {
  const queryClient = useQueryClient()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [disconnectId, setDisconnectId] = useState<string | null>(null)
  const [reconnectStore, setReconnectStore] = useState<StoreResponse | null>(null)
  const [selected, setSelected] = useState<StoreResponse | null>(null)
  const [view, setView] = useState<'stores' | 'issues'>('stores')
  const [filter, setFilter] = useState('All'); const [q, setQ] = useState('')
  const { data: stores, isLoading } = useStores()
  const external = (stores ?? []).filter(s => s.kind !== 'NATIVE')
  const problems = external.filter(isProblem)
  const rows = external
    .filter(s => filter === 'All' ? true : filter === 'Problems' ? isProblem(s) : filter === 'Connected' ? s.status === 'CONNECTED' : s.status === 'DISCONNECTED')
    .filter(s => (s.name + (s.domainNormalised ?? '')).toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => Number(isProblem(b)) - Number(isProblem(a)))
  const disconnectMut = useMutation({
    mutationFn: (id: string) => storesApi.disconnect(id),
    onSuccess: () => { toast.success('Store disconnected — identity, mappings and history retained'); setDisconnectId(null)
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.all }) },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? 'Disconnect failed'),
  })
  return (<>
    <Header fixed><div className="flex items-center gap-2"><Globe className="h-5 w-5" /><h1 className="font-semibold">Website</h1></div>
      <div className="ml-auto flex items-center gap-2"><ThemeSwitch /><ProfileDropdown /></div></Header>
    <Main><div className="mx-auto w-full max-w-[1560px]">
      {!!problems.length && view === 'stores' && <div className="mb-3 flex items-center justify-between rounded-[4px] border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
        <span>{problems.length} store{problems.length > 1 ? 's' : ''} need attention</span>
        <Button size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => setFilter('Problems')}>View problems</Button></div>}
      <div className="mb-3 flex flex-wrap gap-2">
        <div className="flex rounded-[4px] border p-0.5">
          {(['stores','issues'] as const).map(v => <Button key={v} size="sm" variant={view === v ? 'default' : 'ghost'} className="h-8 rounded-[4px] capitalize" onClick={() => setView(v)}>{v}</Button>)}
        </div>
        <div className="relative min-w-52 flex-1"><Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input className="h-9 rounded-[4px] pl-8" placeholder="Search stores…" value={q} onChange={e => setQ(e.target.value)} /></div>
        {['All','Problems','Connected','Disconnected'].map(f =>
          <Button key={f} size="sm" variant={filter === f ? 'default' : 'outline'} className="h-9 rounded-[4px]" onClick={() => setFilter(f)}>{f}</Button>)}
        <Button className="h-9 rounded-[4px]" onClick={() => setDialogOpen(true)}><Plus className="mr-1 h-4 w-4" />Connect store</Button>
      </div>
      {view === 'issues' ? <SyncCenter embedded /> : <Card className="rounded-[4px]"><CardContent className="p-0">
        {isLoading && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
        {rows.map(store => <div key={store.id} className="flex items-center gap-3 border-b px-3 py-2 last:border-0">
          <span className={`h-2.5 w-2.5 rounded-full ${isProblem(store) ? 'bg-destructive' : 'bg-emerald-500'}`} />
          {store.logoUrl ? <img src={store.logoUrl} alt="" className="h-9 w-9 rounded-full object-cover" />
            : <span className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">{store.name.slice(0,1)}</span>}
          <button className="min-w-0 flex-1 text-left" onClick={() => setSelected(store)}>
            <span className="font-medium">{store.name}</span>
            <span className="block truncate text-xs text-muted-foreground">{store.kind} · {store.domainNormalised ?? '—'} · last sync {store.lastSyncAt ?? '—'}</span>
            {isProblem(store) && <span className="block text-xs font-medium text-destructive">{problemLabel(store)}</span>}
          </button>
          {store.domainNormalised && <a href={`https://${store.domainNormalised}`} target="_blank" rel="noreferrer" title="Visit store">
            <ExternalLink className="h-4 w-4 text-muted-foreground" /></a>}
          <Badge>{store.status}</Badge>
          <Badge variant={healthTone(store.healthState) as any}>{store.healthState}</Badge>
          {store.status === 'DISCONNECTED'
            ? <Button size="sm" className="h-8 rounded-[4px]" onClick={() => setReconnectStore(store)}>Reconnect</Button>
            : <Button size="sm" variant="outline" className="h-8 rounded-[4px]" onClick={() => setDisconnectId(store.id)}>Disconnect</Button>}
        </div>)}
        {!isLoading && !rows.length && <p className="p-4 text-sm text-muted-foreground">No stores match.</p>}
      </CardContent></Card>}
    </div></Main>
    <StoreConnectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    <StoreReconnectDialog store={reconnectStore} onClose={() => setReconnectStore(null)} />
    <ConfirmDialog open={disconnectId !== null} onOpenChange={v => { if (!v) setDisconnectId(null) }}
      title="Disconnect store?" desc="Sync stops and webhooks are rejected. Identity, credentials, mappings, orders and history are retained for reconnect."
      confirmText="Disconnect" handleConfirm={() => disconnectId && disconnectMut.mutate(disconnectId)} isLoading={disconnectMut.isPending} />
    {selected && <Dialog open onOpenChange={v => !v && setSelected(null)}>
      <DialogContent className="h-[90dvh] w-[94vw] max-w-[1240px] overflow-y-auto rounded-[6px]">
        <DialogHeader><DialogTitle>{selected.name}</DialogTitle></DialogHeader>
        <ChannelStoreDetail embeddedId={selected.id} />
      </DialogContent></Dialog>}
  </>)
}
