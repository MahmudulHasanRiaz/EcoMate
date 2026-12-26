import { useState } from 'react'
import { RefreshCw, Play } from 'lucide-react'
import { toast } from 'sonner'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { handleServerError } from '@/lib/handle-server-error'
import { capabilityNotices } from './api'
import { useStores } from './hooks'
import {
  runStatusTone,
  failureSummary,
  isAttemptEligibleUi,
  isWebhookFailureReplayableUi,
  syncApi,
  syncItemReasonLabel,
  type SyncRunResponse,
  type SyncAttemptResponse,
  type WebhookFailureResponse,
  type SyncIssueResponse,
} from './sync-api'
import {
  useSyncRuns,
  useSyncRunDetail,
  useSyncIssues,
  useSyncOverrides,
  useSyncAll,
  useSyncAttempts,
  useStoreHealthGrid,
  useOverridesHistory,
  useRetentionStatus,
  useRetryAttempt,
  useRetryAttempts,
  useRetryAllAttempts,
  useIgnoreAttempt,
  useResolveIssue,
  useTriggerRetentionPurge,
  useWebhookFailures,
  useReplayWebhookFailure,
  useIgnoreWebhookFailure,
} from './sync-hooks'
import { SyncOverrides } from './overrides'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { ChannelsBrandScope, cleanChannelText, fmtDateTime, humanize, isUuidLike, useChannelBrandStyle } from './channel-pages'

function formatDuration(run: SyncRunResponse): string {
  if (!run.finishedAt) return 'running…'
  const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * Sync Center (§11 + P11 operations): Overview | History | Product Sync |
 * Failed & Retry | Issues | Overrides | Audit. Default History view shows
 * only Status | Store | Type | Trigger | Started | Duration; failures lead
 * with a business sentence + primary action; technical detail is
 * expandable; capability limitations render as informational rows, never
 * failures. P11 adds: attempt-level retry now/selected/all-eligible +
 * ignore-with-note, issue resolve/ignore with notes, store health grid,
 * override audit history, retention status, widened-window visibility.
 */
export function SyncCenter({ embedded = false, initialTab = 'history' }: { embedded?: boolean; initialTab?: string } = {}) {
  const brandStyle = useChannelBrandStyle()
  const [tab, setTab] = useState(initialTab)
  const [runPage,setRunPage]=useState(1)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [syncAllScope, setSyncAllScope] = useState<'PRODUCT' | 'ORDERS'>('PRODUCT')
  const { data: runs, refetch, isError: runsError } = useSyncRuns()
  const { data: stores } = useStores()
  const { data: issues, isError: issuesError, refetch: refetchIssues } = useSyncIssues('OPEN')
  const { data: overrides } = useSyncOverrides()
  const dedupedIssues = (() => {
    const seen = new Map<string, SyncIssueResponse>()
    for (const issue of issues ?? []) {
      const key = [issue.code, issue.storeId, issue.productId ?? issue.productSku ?? '', issue.field ?? '', cleanChannelText(issue.message)].join('|')
      const prev = seen.get(key)
      if (!prev || String(issue.lastSeenAt) > String(prev.lastSeenAt)) {
        seen.set(key, prev ? { ...issue, occurrences: prev.occurrences + issue.occurrences } : issue)
      }
    }
    return [...seen.values()]
  })()
  const syncAllMut = useSyncAll()
  const storeName = (id?: string | null) => stores?.find((s) => s.id === id)?.name ?? 'Store'

  const onSyncAll = (scope: 'PRODUCT' | 'ORDERS') => {
    syncAllMut.mutate(scope, {
      onSuccess: (res: unknown) => {
        const r = res as { childRunIds: string[]; excludedNativeCount: number }
        const label = scope === 'ORDERS' ? 'Order reconcile' : 'Product sync'
        toast.success(`${label} started on ${r.childRunIds.length} stores (${r.excludedNativeCount} native excluded)`)
        void refetch()
      },
      onError: handleServerError,
    })
  }

  return (
    <ChannelsBrandScope>
      {!embedded && (<Header fixed>
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-[4px] bg-primary/10 text-primary"><RefreshCw className="h-5 w-5" /></span>
          <h1 className="font-semibold">Sync Center</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-[4px] border p-0.5" role="group" aria-label="Sync-all scope">
            <Button className="rounded-[4px]"
              size="sm"
              variant={syncAllScope === 'PRODUCT' ? 'default' : 'ghost'}
              onClick={() => setSyncAllScope('PRODUCT')}
            >
              Products
            </Button>
            <Button className="rounded-[4px]"
              size="sm"
              variant={syncAllScope === 'ORDERS' ? 'default' : 'ghost'}
              onClick={() => setSyncAllScope('ORDERS')}
            >
              Orders
            </Button>
          </div>
          <Button className="rounded-[4px]" size="sm" onClick={() => onSyncAll(syncAllScope)} disabled={syncAllMut.isPending}>
            <Play className="mr-1 h-4 w-4" /> Sync all stores
          </Button>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>)}
      <Main>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="h-auto flex-wrap justify-start rounded-[4px]">
            <TabsTrigger className="rounded-[2px]" value="overview">Overview</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="history">History</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="product">Product Sync</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="retry">Failed &amp; Retry</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="webhook-failures">Failed deliveries</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="issues">Issues{dedupedIssues.length > 0 ? ` (${dedupedIssues.length})` : ''}</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="overrides">Overrides{(overrides?.length ?? 0) > 0 ? ` (${overrides?.length})` : ''}</TabsTrigger>
            <TabsTrigger className="rounded-[2px]" value="audit">Audit</TabsTrigger>
          </TabsList>

          {(runsError || issuesError) && (
            <div role="alert" className="mt-3 flex items-center justify-between gap-3 rounded-[4px] border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              <span>Could not load sync data — counts below may be incomplete.</span>
              <Button variant="outline" size="sm" className="h-8 rounded-[4px]" onClick={() => { void refetch(); void refetchIssues() }}>Retry</Button>
            </div>
          )}
          <TabsContent value="overview">
            <div className="grid gap-4 md:grid-cols-3">
              <Card className="rounded-[4px] shadow-none">
                <CardHeader><CardTitle className="text-base">Active runs</CardTitle></CardHeader>
                <CardContent className="text-2xl font-semibold">
                  {(runs ?? []).filter((r) => r.status === 'RUNNING').length}
                </CardContent>
              </Card>
              <Card className="rounded-[4px] shadow-none">
                <CardHeader><CardTitle className="text-base">Open issues</CardTitle></CardHeader>
                <CardContent className="text-2xl font-semibold">{dedupedIssues.length}</CardContent>
              </Card>
              <Card className="rounded-[4px] shadow-none">
                <CardHeader><CardTitle className="text-base">Pending overrides</CardTitle></CardHeader>
                <CardContent className="text-2xl font-semibold">{overrides?.length ?? 0}</CardContent>
              </Card>
            </div>
            <StoreHealthGrid />
            <RetentionCard />
            {(stores ?? []).some(s=>s.kind!=='NATIVE'&&capabilityNotices(s.capabilities).length>0) && <Card className="mt-4 rounded-[4px] shadow-none">
              <CardHeader><CardTitle className="text-base">Capability notices</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {(stores ?? []).filter(s=>s.kind!=='NATIVE').flatMap((s) =>
                  capabilityNotices(s.capabilities).map((n) => (
                    <div key={`${s.id}-${n}`} className="text-sm text-muted-foreground">
                      <span className="font-medium text-foreground">{s.name}:</span> {n}
                    </div>
                  )),
                )}
              </CardContent>
            </Card>}
          </TabsContent>

          <TabsContent value="history">
            <Card className="rounded-[4px] shadow-none">
              <CardContent className="min-w-0 max-w-full space-y-2 pt-4">
                <div className="hidden grid-cols-[104px_minmax(0,1fr)_128px_104px_176px_72px_84px] gap-2 border-b pb-2 text-xs font-semibold text-muted-foreground lg:grid"><span className="min-w-0">Status</span><span className="min-w-0">Store</span><span className="min-w-0">Type</span><span className="min-w-0">Trigger</span><span className="min-w-0">Started</span><span className="min-w-0">Duration</span><span className="min-w-0 text-right">Action</span></div>
                {(runs ?? []).slice((runPage-1)*25,runPage*25).map((run) => {
                  const failed = run.status === 'FAILED' || run.status === 'PARTIAL'
                  const summary = failed ? failureSummary(run, storeName(run.storeId)) : null
                  return (
                    <div key={run.id} className="grid min-w-0 grid-cols-[104px_minmax(0,1fr)_84px] items-center gap-2 border-b py-2 last:border-0 lg:grid-cols-[104px_minmax(0,1fr)_128px_104px_176px_72px_84px]">
                      <Badge className="w-fit max-w-full whitespace-normal break-words rounded-[2px] text-left" variant={runStatusTone(run.status) as never}>{humanize(run.status)}</Badge>
                      <span className="min-w-0 break-words text-sm leading-snug">{storeName(run.storeId)}</span>
                      <span className="hidden min-w-0 break-words text-sm leading-snug text-muted-foreground lg:block">{humanize(run.scope)}</span>
                      <span className="hidden min-w-0 break-words text-sm leading-snug text-muted-foreground lg:block">{humanize(run.triggerType)}</span>
                      <span className="hidden min-w-0 whitespace-normal break-words text-sm leading-snug text-muted-foreground lg:block">{fmtDateTime(run.startedAt)}</span>
                      <span className="hidden min-w-0 whitespace-normal break-words text-sm leading-snug text-muted-foreground lg:block">{formatDuration(run)}</span>
                      <Button className="w-[84px] shrink-0 whitespace-nowrap rounded-[4px] justify-self-end" size="sm" variant="outline" onClick={() => setDetailId(run.id)}>Detail</Button>
                      {(run.widenedWindow ?? (run.windowDays != null ? { days: run.windowDays, reason: run.wideningReason } : null)) && (
                        <span className="col-span-full min-w-0 break-words text-xs leading-snug text-muted-foreground">
                          Window {(run.widenedWindow?.days ?? run.windowDays)} days
                          {(run.widenedWindow?.reason ?? run.wideningReason) ? ` — ${humanize(run.widenedWindow?.reason ?? run.wideningReason)}` : ''}
                        </span>
                      )}
                      {summary && <span className="col-span-full min-w-0 break-words text-sm leading-snug">{summary.sentence}</span>}
                    </div>
                  )
                })}
                {(runs ?? []).length === 0 && <p className="text-sm text-muted-foreground">No sync runs yet.</p>}
                {(runs ?? []).length > 25 && <div className="flex items-center gap-2 pt-2 text-sm text-muted-foreground"><Button size="sm" variant="outline" className="rounded-[4px]" disabled={runPage<=1} onClick={()=>setRunPage(runPage-1)}>Prev</Button><span>Page {runPage} of {Math.ceil((runs??[]).length/25)} · {(runs??[]).length} runs</span><Button size="sm" variant="outline" className="rounded-[4px]" disabled={runPage>=Math.ceil((runs??[]).length/25)} onClick={()=>setRunPage(runPage+1)}>Next</Button></div>}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="product">
            <Card className="rounded-[4px] shadow-none">
              <CardHeader><CardTitle className="text-base">Product sync per store</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {(stores ?? []).filter((s) => s.kind !== 'NATIVE').map((s) => (
                  <div key={s.id} className="flex min-w-0 flex-wrap items-center gap-2 border-b py-2 last:border-0">
                    <span className="min-w-0 break-words text-sm font-medium leading-snug">{s.name}</span>
                    <span className="min-w-0 flex-1 break-words text-sm leading-snug text-muted-foreground">Last sync {fmtDateTime(s.lastSyncAt)}</span>
                    <Button className="rounded-[4px]"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        syncApi.triggerStoreSync(s.id).then(() => {
                          toast.success(`Sync started for ${s.name}`)
                          void refetch()
                        }).catch(handleServerError)
                      }
                    >
                      Sync now
                    </Button>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="retry">
            <FailedRetry onDone={() => void refetch()} />
          </TabsContent>

          <TabsContent value="webhook-failures">
            <WebhookFailures />
          </TabsContent>

          <TabsContent value="issues">
            <Card className="rounded-[4px] shadow-none">
              <CardContent className="space-y-2 pt-4">
                {Object.entries(dedupedIssues.reduce<Record<string, SyncIssueResponse[]>>((acc, issue) => {
                  const k = issue.code; (acc[k] = acc[k] ?? []).push(issue); return acc
                }, {})).map(([code, group]) => (
                  <div key={code} className="min-w-0">
                    <div className="mb-1 mt-3 flex flex-wrap items-center gap-2 first:mt-0">
                      <span className="max-w-full break-words rounded-[2px] border bg-muted/50 px-[7px] py-0.5 text-[11px] font-bold">{humanize(code)}</span>
                      <span className="text-xs font-semibold text-muted-foreground">{group.length} open</span>
                    </div>
                    {group.map((issue) => <IssueRow key={issue.id} issue={issue} />)}
                  </div>
                ))}
                {dedupedIssues.length === 0 && <p className="text-sm text-muted-foreground">No open issues.</p>}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="overrides">
            <SyncOverrides />
          </TabsContent>

          <TabsContent value="audit">
            <OverrideAudit />
          </TabsContent>
        </Tabs>

        <Sheet open={!!detailId} onOpenChange={(open) => { if (!open) setDetailId(null) }}>
          <SheetContent style={brandStyle} className="w-full sm:max-w-xl rounded-none">
            <SheetHeader><SheetTitle>Sync run detail</SheetTitle></SheetHeader>
            {detailId && <SyncRunDetail runId={detailId} />}
          </SheetContent>
        </Sheet>
      </Main>
    </ChannelsBrandScope>
  )
}

function StoreHealthGrid() {
  const { data: grid } = useStoreHealthGrid()
  if (!grid || grid.length === 0) return null
  return (
    <Card className="mt-4 rounded-[4px] shadow-none">
      <CardHeader>
        <CardTitle className="text-base">Store health</CardTitle>
        
      </CardHeader>
      <CardContent className="space-y-2">
        {grid.map((row) => (
          <div key={row.storeId} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm last:border-0">
            <Badge className="rounded-[2px]" variant={row.healthState === 'HEALTHY' ? 'success' as never : row.healthState === 'ERROR' ? 'destructive' : 'warning' as never}>
              {humanize(row.healthState)}
            </Badge>
            <span className="min-w-0 break-words font-medium leading-snug">{row.name}</span>
            <span className="text-muted-foreground">{humanize(row.provider)}</span>
            <span className="text-muted-foreground">open issues {row.openIssues}</span>
            <span className="text-muted-foreground">active runs {row.activeRuns}</span>
            <span className="min-w-0 break-words text-xs leading-snug text-muted-foreground">Checked {fmtDateTime(row.lastHealthCheckAt)} · Last sync {fmtDateTime(row.lastSyncAt)}</span>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}

function RetentionCard() {
  const { data: status } = useRetentionStatus()
  const purgeMut = useTriggerRetentionPurge()
  if (!status) return null
  return (
    <Card className="mt-4 rounded-[4px] shadow-none">
      <CardHeader>
        <CardTitle className="text-base">Retention</CardTitle>
        <CardDescription>
          Runs and items {status.policy.syncRunsDays} days · attempts {status.policy.syncAttemptsDays} days · resolved or ignored issues {status.policy.resolvedIgnoredIssuesDays} days · open issues kept · deliveries {status.policy.webhookDeliveriesDays} days · health checks {status.policy.healthChecksDays} days.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">
          Last purge: {status.lastPurgeRun ? `${humanize(status.lastPurgeRun.status)} · ${fmtDateTime(status.lastPurgeRun.startedAt)}` : '—'}
        </span>
        <Button className="rounded-[4px]"
          size="sm"
          variant="outline"
          disabled={purgeMut.isPending}
          onClick={() =>
            purgeMut.mutate(undefined, {
              onSuccess: () => toast.success('Retention purge enqueued'),
              onError: handleServerError,
            })
          }
        >
          Purge now
        </Button>
      </CardContent>
    </Card>
  )
}

function FailedRetry({ onDone }: { onDone: () => void }) {
  const { data: attempts, refetch } = useSyncAttempts()
  const retryOne = useRetryAttempt()
  const retrySel = useRetryAttempts()
  const retryAll = useRetryAllAttempts()
  const ignoreMut = useIgnoreAttempt()
  const [selected, setSelected] = useState<string[]>([])
  const [note, setNote] = useState('')
  const [page,setPage]=useState(1)

  const eligible = (attempts ?? []).filter((a: SyncAttemptResponse) => isAttemptEligibleUi(a))
  const toggle = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const after = (msg: string) => {
    toast.success(msg)
    setSelected([])
    void refetch()
    onDone()
  }

  return (
    <Card className="rounded-[4px] shadow-none">
      <CardContent className="space-y-3 pt-4">
        <div className="flex flex-wrap gap-2">
          <Button className="rounded-[4px]"
            size="sm"
            variant="outline"
            disabled={selected.length === 0 || retrySel.isPending}
            onClick={() =>
              retrySel.mutate(selected, {
                onSuccess: (res: unknown) => after(`Retried ${(res as { retried: number }).retried} attempts`),
                onError: handleServerError,
              })
            }
          >
            Retry selected ({selected.length})
          </Button>
          <Button className="rounded-[4px]"
            size="sm"
            variant="outline"
            disabled={eligible.length === 0 || retryAll.isPending}
            onClick={() =>
              retryAll.mutate(undefined, {
                onSuccess: (res: unknown) => after(`Retried ${(res as { retried: number }).retried} eligible attempts`),
                onError: handleServerError,
              })
            }
          >
            Retry all eligible ({eligible.length})
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input name="attempt-ignore-note" autoComplete="off"
            className="h-9 min-w-52 flex-1 rounded-[4px] border px-2 text-sm"
            placeholder="Ignore note (required)…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <Button className="rounded-[4px]"
            size="sm"
            variant="outline"
            disabled={selected.length === 0 || !note.trim() || ignoreMut.isPending}
            onClick={async () => {
              for (const id of selected) {
                await ignoreMut.mutateAsync({ id, note: note.trim() }).catch(handleServerError)
              }
              after(`Ignored ${selected.length} attempts`)
              setNote('')
            }}
          >
            Ignore selected with note
          </Button>
        </div>
        {(attempts ?? []).slice((page-1)*25,page*25).map((a: SyncAttemptResponse) => {
          const ok = isAttemptEligibleUi(a)
          return (
            <div key={a.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm last:border-0">
              <input type="checkbox" checked={selected.includes(a.id)} onChange={() => toggle(a.id)} aria-label="Select attempt" />
              <Badge className="rounded-[2px]" variant={a.status === 'FAILED' || a.status === 'DEAD' ? 'destructive' : 'outline'}>{humanize(a.status)}</Badge>
              <span className="min-w-0 flex-1 break-words leading-snug text-muted-foreground">{(!isUuidLike(a.productName) && a.productName) || humanize(a.objectType)}{a.productSku && !isUuidLike(a.productSku) ? ` · ${a.productSku}` : ''}{a.storeName && !isUuidLike(a.storeName) ? ` · ${a.storeName}` : ''} · {fmtDateTime(a.createdAt)}</span>
              {a.errorCategory && <span className="min-w-0 break-words text-xs text-muted-foreground">{humanize(a.errorCategory)}</span>}
              {a.errorMessage && cleanChannelText(a.errorMessage) !== '—' && <span className="min-w-0 break-words text-xs leading-snug text-destructive">{cleanChannelText(a.errorMessage)}</span>}
              <Button className="rounded-[4px]"
                size="sm"
                variant="outline"
                disabled={!ok || retryOne.isPending}
                title={ok ? 'Retry now' : 'Not eligible (waiting, terminal or already handled)'}
                onClick={() =>
                  retryOne.mutate(a.id, {
                    onSuccess: () => after('Retry enqueued'),
                    onError: handleServerError,
                  })
                }
              >
                Retry now
              </Button>
            </div>
          )
        })}
        {(attempts ?? []).length === 0 && <p className="text-sm text-muted-foreground">No attempts in the 90-day window.</p>}
        {(attempts ?? []).length > 25 && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Button size="sm" variant="outline" className="rounded-[4px]" disabled={page<=1} onClick={()=>setPage(page-1)}>Prev</Button><span>Page {page} of {Math.ceil((attempts??[]).length/25)}</span><Button size="sm" variant="outline" className="rounded-[4px]" disabled={page>=Math.ceil((attempts??[]).length/25)} onClick={()=>setPage(page+1)}>Next</Button></div>}
      </CardContent>
    </Card>
  )
}

/** Plain-English labels for failure reasons (Phase 9 G-16). */
const WEBHOOK_FAILURE_LABELS: Record<string, string> = {
  SIGNATURE_MISMATCH: 'Signature mismatch',
  NO_SECRET: 'No webhook secret',
  UNKNOWN_STORE: 'Unknown store',
  MISSING_DELIVERY_ID: 'Missing delivery id',
  ENQUEUE_FAILED: 'Could not queue',
  INGEST_FAILED: 'Ingest failed',
  AUTO_SYNC_DISABLED: 'Auto-sync off (skipped)',
  ORDER_SYNC_SCOPE_DISABLED: 'Order sync off (skipped)',
}

/**
 * Failed webhook deliveries (Phase 9 G-12/G-16): per-store list of
 * `StoreWebhookFailure` rows with manual Replay + Ignore. Replay
 * re-enqueues the ingest job (priority 1); the row flips to RESOLVED
 * only when the order is verified afterwards — enqueueing is not
 * success. Only OPEN ENQUEUE_FAILED / INGEST_FAILED rows with a known
 * external order id are replayable (signature/unknown-store rows never
 * had a verified payload to re-fetch).
 */
function WebhookFailures() {
  const { data: stores } = useStores()
  const [storeId, setStoreId] = useState('')
  const [status, setStatus] = useState('OPEN')
  const [page, setPage] = useState(1)
  const effectiveStoreId = storeId || stores?.find(s=>s.kind!=='NATIVE')?.id || ''
  const { data, isLoading, refetch } = useWebhookFailures(effectiveStoreId || undefined, {
    status: status === 'ALL' ? undefined : status,
    page,
  })
  const replayMut = useReplayWebhookFailure()
  const ignoreMut = useIgnoreWebhookFailure()
  const rows = data?.data ?? []
  const meta = data?.meta

  return (
    <Card className="rounded-[4px] shadow-none">
      <CardContent className="space-y-3 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm font-medium">Store <span className="mt-1 block w-56"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" value={effectiveStoreId}
            options={(stores ?? []).filter(s=>s.kind!=='NATIVE').map(s=>({id:s.id,label:s.name}))}
            onChange={v=>{setStoreId(v);setPage(1)}} /></span></label>
          <label className="text-sm font-medium">Status <span className="mt-1 block w-40"><SearchableSelect triggerClassName="h-9 rounded-[4px] shadow-none" value={status}
            options={[{id:'OPEN',label:'Open'},{id:'RESOLVED',label:'Resolved'},{id:'IGNORED',label:'Ignored'},{id:'ALL',label:'All'}]}
            onChange={v=>{setStatus(v);setPage(1)}} /></span></label>
          <Button className="rounded-[4px]" size="sm" variant="outline" onClick={() => void refetch()}>
            Refresh
          </Button>
        </div>
        {isLoading && <p className="text-sm text-muted-foreground">Loading failed deliveries…</p>}
        {!isLoading &&
          rows.map((f: WebhookFailureResponse) => {
            const replayable = isWebhookFailureReplayableUi(f)
            return (
              <div key={f.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-sm last:border-0">
                <Badge className="rounded-[2px]"
                  variant={
                    f.status === 'OPEN' ? 'destructive' : f.status === 'RESOLVED' ? ('success' as never) : 'outline'
                  }
                >
                  {humanize(f.status)}
                </Badge>
                <span className="font-medium">{WEBHOOK_FAILURE_LABELS[f.reason] ?? humanize(f.reason)}</span>
                {f.topic && <span className="text-muted-foreground">{humanize(f.topic)}</span>}
                {f.payload?.externalOrderId && (
                  <span className="text-muted-foreground">Store order {f.payload.externalOrderId}</span>
                )}
                {f.occurrences > 1 && <span className="text-xs text-muted-foreground">×{f.occurrences}</span>}
                <span className="text-xs text-muted-foreground">
                  Last seen {fmtDateTime(f.lastSeenAt)}
                </span>
                <Button className="rounded-[4px]"
                  size="sm"
                  variant="outline"
                  disabled={!replayable || replayMut.isPending}
                  title={
                    replayable
                      ? 'Re-fetch the order and retry ingest'
                      : 'Only open enqueue/ingest failures with a known order can be replayed'
                  }
                  onClick={() =>
                    replayMut.mutate(
                      { storeId: effectiveStoreId, failureId: f.id },
                      {
                        onSuccess: () => toast.success('Replay enqueued — the row resolves once the order is verified'),
                        onError: handleServerError,
                      },
                    )
                  }
                >
                  Retry
                </Button>
                {f.status === 'OPEN' && (
                  <Button className="rounded-[4px]"
                    size="sm"
                    variant="outline"
                    disabled={ignoreMut.isPending}
                    onClick={() =>
                      ignoreMut.mutate(
                        { storeId: effectiveStoreId, failureId: f.id },
                        {
                          onSuccess: () => toast.success('Failure ignored'),
                          onError: handleServerError,
                        },
                      )
                    }
                  >
                    Ignore
                  </Button>
                )}
              </div>
            )
          })}
        {!isLoading && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">No failed deliveries for this store.</p>
        )}
        {meta && meta.totalPages > 1 && (
          <div className="flex items-center gap-2 text-sm">
            <Button className="rounded-[4px]" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            <span className="text-muted-foreground">
              Page {meta.page} of {meta.totalPages} ({meta.total} total)
            </span>
            <Button className="rounded-[4px]"
              size="sm"
              variant="outline"
              disabled={page >= meta.totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

const cleanIssueMessage = cleanChannelText
function IssueRow({ issue }: { issue: SyncIssueResponse }) {
  const mut = useResolveIssue()
  const [note, setNote] = useState('')
  const act = (ignore: boolean) => {
    if (!note.trim()) return
    mut.mutate(
      { id: issue.id, note: note.trim(), ignore },
      {
        onSuccess: () => {
          toast.success(ignore ? 'Issue ignored' : 'Issue resolved')
          setNote('')
        },
        onError: handleServerError,
      },
    )
  }
  const message = cleanIssueMessage(issue.message)
  const meta = [
    `×${issue.occurrences}`,
    issue.storeName && !isUuidLike(issue.storeName) ? issue.storeName : null,
    issue.productName && !isUuidLike(issue.productName) ? issue.productName : null,
    issue.productSku && !isUuidLike(issue.productSku) ? issue.productSku : null,
    issue.lastSeenAt ? `Last seen ${fmtDateTime(issue.lastSeenAt)}` : null,
  ].filter(Boolean).join(' · ')
  return (
    <div className="min-w-0 border-b py-2 last:border-0">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="max-w-full whitespace-normal break-words rounded-[2px] text-left" variant="outline">{humanize(issue.code)}</Badge>
        {issue.field && <Badge className="max-w-full whitespace-normal break-words rounded-[2px] text-left" variant="secondary">{humanize(issue.field)}</Badge>}
        <span className="min-w-0 break-words text-sm leading-snug">{message === '—' ? 'Issue details not recorded' : message}</span>
        <span className="min-w-0 break-words text-sm leading-snug text-muted-foreground">{meta}</span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input name="issue-resolution-note" aria-label="Resolution note (required)" autoComplete="off"
          className="h-9 min-w-52 flex-1 rounded-[4px] border px-2 text-sm"
          placeholder="Resolution note (required)…"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <Button className="rounded-[4px] disabled:cursor-not-allowed" size="sm" variant="outline" disabled={mut.isPending || !note.trim()} title={!note.trim() ? 'Add a resolution note first' : undefined} onClick={() => act(false)}>
          Resolve with note
        </Button>
        <Button className="rounded-[4px] disabled:cursor-not-allowed" size="sm" variant="outline" disabled={mut.isPending || !note.trim()} title={!note.trim() ? 'Add a resolution note first' : undefined} onClick={() => act(true)}>
          Ignore with note
        </Button>
        {!note.trim() && <span className="text-xs text-muted-foreground">Add a note to enable Resolve / Ignore.</span>}
      </div>
    </div>
  )
}

function OverrideAudit() {
  const { data: rows } = useOverridesHistory()
  const [page,setPage]=useState(1)
  return (
    <Card className="rounded-[4px] shadow-none">
      <CardHeader>
        <CardTitle className="text-base">Override audit history</CardTitle>
        
      </CardHeader>
      <CardContent className="space-y-1">
        {(rows ?? []).slice((page-1)*25,page*25).map((row) => (
          <details key={row.id} className="border-b py-1 text-sm last:border-0">
            <summary className="min-w-0 cursor-pointer break-words leading-snug">
              <Badge variant="outline" className="mr-2 max-w-full whitespace-normal break-words rounded-[2px] text-left">{humanize(row.status)}</Badge>
              {(!isUuidLike(row.productName) && row.productName) || humanize(row.field ?? row.objectType)}{row.storeName && !isUuidLike(row.storeName) ? ` · ${row.storeName}` : ''} · {humanize(row.field)} · {fmtDateTime(row.createdAt)}
            </summary>
            <p className="mt-1 min-w-0 break-words leading-snug text-muted-foreground">{cleanChannelText(row.reason)}</p>
          </details>
        ))}
        {(rows ?? []).length === 0 && <p className="text-sm text-muted-foreground">No override actions recorded yet.</p>}
        {(rows ?? []).length > 25 && <div className="flex items-center gap-2 pt-2 text-sm text-muted-foreground"><Button size="sm" variant="outline" className="rounded-[4px]" disabled={page<=1} onClick={()=>setPage(page-1)}>Prev</Button><span>Page {page} of {Math.ceil((rows??[]).length/25)}</span><Button size="sm" variant="outline" className="rounded-[4px]" disabled={page>=Math.ceil((rows??[]).length/25)} onClick={()=>setPage(page+1)}>Next</Button></div>}
      </CardContent>
    </Card>
  )
}

/** sync-run-detail Sheet: summary + timeline + counts + items + errors (+widened window). */
export function SyncRunDetail({ runId }: { runId: string }) {
  const { data: run } = useSyncRunDetail(runId)
  if (!run) return <p className="text-sm text-muted-foreground">Loading…</p>
  const widened = run.widenedWindow ?? (run.windowDays != null ? { days: run.windowDays, reason: run.wideningReason } : null)
  return (
    <div className="space-y-3 pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="rounded-[2px]" variant={runStatusTone(run.status) as never}>{humanize(run.status)}</Badge>
        <span className="text-sm">{humanize(run.scope)} · {humanize(run.triggerType)} · {fmtDateTime(run.startedAt)}</span>
        {run.provider && <Badge className="rounded-[2px]" variant="secondary">{humanize(run.provider)}</Badge>}
      </div>
      {widened && (
        <p className="text-sm text-muted-foreground">
          Window: {widened.days} days{widened.reason ? ` — ${humanize(widened.reason)}` : ''}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
        {((run.scope === 'PRODUCT_IMPORT'
          ? [['Created', run.createdCount], ['Linked', run.updatedCount], ['Skipped', run.skippedCount], ['Failed', run.failedCount]]
          : [['Created', run.createdCount], ['Updated', run.updatedCount], ['Skipped', run.skippedCount], ['Failed', run.failedCount]]) as [string, number][]).map(([label, n]) => (
          <Card className="rounded-[4px] shadow-none" key={label}><CardContent className="pt-3"><div className="text-xl font-semibold">{n}</div><div className="text-xs text-muted-foreground">{label}</div></CardContent></Card>
        ))}
      </div>
      <div className="space-y-1">
        {(run.items ?? []).map((item) => (
          <details key={item.id} className="border-b py-1 text-sm last:border-0">
            <summary className="cursor-pointer">
              <Badge variant="outline" className="mr-2 rounded-[2px]">{humanize(item.status)}</Badge>
              {humanize(item.objectType)}{item.field ? ` · ${humanize(item.field)}` : ''}
            </summary>
            {/* Item reasons surface verbatim — EMPTY_SWEEP renders as the
                plain-English explanation, so an empty sweep never reads as
                a bare success with 0 counts. */}
            <p className="mt-1 text-muted-foreground">{syncItemReasonLabel(item.reason)}</p>
          </details>
        ))}
        {(run.items ?? []).length === 0 && <p className="text-sm text-muted-foreground">No items recorded.</p>}
      </div>
    </div>
  )
}
