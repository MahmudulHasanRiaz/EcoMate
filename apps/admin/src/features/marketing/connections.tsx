import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plug, Eye, EyeOff, Trash2, Search, ChevronDown } from 'lucide-react'

import { EcoMateLoader } from '@/assets/ecomate-loader'
import {
  marketingApi,
  fmtDate,
  apiErrorMessage,
  connectionState,
  canFullyDeleteConnection,
  isActivityConflict,
  isDisconnectedConnection,
  enabledOAuthPlatforms,
  attributionFeatureFor,
  isOAuthPlatform,
  oauthPlatformLabel,
  type ConnectionResponse,
  type ConnectionState,
  type OAuthPlatformSlug,
} from './api'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogAction, AlertDialogCancel,
} from '@/components/ui/alert-dialog'
import {
  Collapsible, CollapsibleTrigger, CollapsibleContent,
} from '@/components/ui/collapsible'
import {
  Table, TableHeader, TableRow, TableHead, TableBody, TableCell,
} from '@/components/ui/table'
import { MarketingAccessGate, useMarketingAccess } from './access'
import { useEntitlementsStore } from '@/stores/entitlements-store'

const STATE_BADGE: Record<ConnectionState, { label: string; variant: 'success' | 'warning' | 'danger' | 'outline' }> = {
  connected: { label: 'Connected', variant: 'success' },
  expiring: { label: 'Expiring soon', variant: 'warning' },
  expired: { label: 'Expired', variant: 'danger' },
  error: { label: 'Error', variant: 'danger' },
  disconnected: { label: 'Disconnected', variant: 'outline' },
}

type ConfirmAction = { kind: 'disconnect' | 'remove'; connection: ConnectionResponse } | null

export function MarketingConnections() {
  return (
    <MarketingAccessGate title="Connections">
      <MarketingConnectionsPage />
    </MarketingAccessGate>
  )
}

function MarketingConnectionsPage() {
  const queryClient = useQueryClient()
  const [showToken, setShowToken] = useState(false)
  const [form, setForm] = useState({ name: '', metaAccessToken: '' })
  const [starting, setStarting] = useState<OAuthPlatformSlug | null>(null)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmAction>(null)
  const [showDisconnected, setShowDisconnected] = useState(false)
  const { canManage } = useMarketingAccess()

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['marketing-connections', showDisconnected],
    queryFn: () =>
      marketingApi.connections.list({ includeDisconnected: showDisconnected }).then((r) => r.data),
  })
  // Disconnected connections keep their history but stay out of the main
  // list unless asked for (Boss 2026-12-09). Filtered client-side too, so
  // this holds even before the backend honours includeDisconnected.
  const visibleConnections = (data ?? []).filter(
    (c) => showDisconnected || !isDisconnectedConnection(c),
  )
  const hiddenDisconnected = (data ?? []).length - visibleConnections.length

  // OAuth connect is config-gated per platform: a platform's button is
  // shown only when the backend reports it configured (oauthEnabled).
  // Unconfigured platforms stay hidden; each is gated independently.
  const { data: platforms } = useQuery({
    queryKey: ['marketing-platforms'],
    queryFn: () => marketingApi.platforms().then((r) => r.data),
  })
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const entitlementsLoaded = useEntitlementsStore((s) => s.loaded)
  // Per-provider micros: a provider not in the plan shows no connect
  // card (existing connections/history below stay visible). While
  // entitlements load, render normally — the API is the authority.
  const providerIncluded = (slug: string) => {
    const feature = attributionFeatureFor(slug)
    return !feature || !entitlementsLoaded || hasFeature(feature)
  }
  const oauthPlatforms = useMemo(
    () =>
      enabledOAuthPlatforms(platforms).filter((p) => providerIncluded(p.slug)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [platforms, entitlementsLoaded, hasFeature],
  )
  const oauthEnabledSlugs = useMemo(
    () => new Set(oauthPlatforms.map((p) => p.slug as string)),
    [oauthPlatforms],
  )

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['marketing-connections'] })
    queryClient.invalidateQueries({ queryKey: ['marketing-connections-list'] })
    queryClient.invalidateQueries({ queryKey: ['marketing-ad-accounts'] })
    queryClient.invalidateQueries({ queryKey: ['marketing-ad-accounts-funding'] })
  }

  // Post-OAuth return: backend redirects here with ?pendingId=… (picker)
  // or ?oauth_error=… (toast). Consume once, then strip the params so a
  // refresh does not reopen the picker.
  const returnHandled = useRef(false)
  useEffect(() => {
    if (returnHandled.current) return
    returnHandled.current = true
    const params = new URLSearchParams(window.location.search)
    const pending = params.get('pendingId') ?? params.get('pending')
    const error = params.get('oauth_error')
    if (!pending && !error) return
    params.delete('pendingId')
    params.delete('pending')
    params.delete('oauth_error')
    const qs = params.toString()
    window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''))
    if (error) toast.error(error)
    if (pending) setPendingId(pending)
  }, [])

  const startOAuth = async (platform: OAuthPlatformSlug, reconnectConnectionId?: string) => {
    setStarting(platform)
    try {
      // Absolute URL: the callback runs on the API host and redirects
      // back here — a bare pathname would land on the API host.
      const { data: res } = await marketingApi.connections.oauthStart(
        platform,
        window.location.origin + window.location.pathname,
        reconnectConnectionId,
      )
      if (!res?.url) throw new Error('missing url')
      window.location.assign(res.url)
    } catch (e: any) {
      setStarting(null)
      const status = e?.response?.status
      toast.error(
        status === 404 || status === 501
          ? `${oauthPlatformLabel(platform)} OAuth is not configured yet`
          : apiErrorMessage(e, `Could not start ${oauthPlatformLabel(platform)} connect`),
      )
    }
  }

  const createMut = useMutation({
    mutationFn: () =>
      marketingApi.connections.create({ provider: 'facebook', name: form.name, accessToken: form.metaAccessToken }),
    onSuccess: () => {
      toast.success('Connection created (token validated with Meta)')
      setForm({ name: '', metaAccessToken: '' })
      invalidate()
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Connection failed — check token')),
  })

  const disconnectMut = useMutation({
    mutationFn: (id: string) => marketingApi.connections.disconnect(id),
    onSuccess: () => { toast.success('Disconnected'); setConfirm(null); invalidate() },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Disconnect failed')),
  })

  const removeMut = useMutation({
    mutationFn: (id: string) => marketingApi.connections.remove(id),
    onSuccess: (res: any) => {
      // Backend remove semantics: activity → soft-disconnect instead
      // of delete (deleted:false). Say which actually happened.
      toast.success(
        res?.data?.deleted === false
          ? 'Connection disconnected — it has EcoMate activity, so history is kept'
          : 'Connection deleted',
      )
      setConfirm(null); invalidate()
    },
    onError: (e: any) => {
      // Activity appeared since the list loaded: delete is refused (409).
      // Offer disconnect instead of leaving the user stuck.
      if (isActivityConflict(e) && confirm) {
        toast.error('This connection has EcoMate activity, so it cannot be deleted. Disconnect it instead — history is kept.')
        setConfirm({ kind: 'disconnect', connection: confirm.connection })
        invalidate()
        return
      }
      toast.error(apiErrorMessage(e, 'Delete failed'))
    },
  })

  const confirmPending = disconnectMut.isPending || removeMut.isPending

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Plug className="h-5 w-5" />
          <h1 className="text-lg font-semibold">Connections</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className="space-y-3">
          {canManage && oauthPlatforms.length > 0 && (
            <div className="grid gap-3 sm:grid-cols-3">
              {oauthPlatforms.map((p) => (
                <Card key={p.slug}>
                  <CardContent className="flex items-center justify-between gap-3 p-4">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{p.label}</p>
                      <p className="text-xs text-muted-foreground">Connect with OAuth</p>
                    </div>
                    <Button size="sm" disabled={starting !== null} onClick={() => startOAuth(p.slug)}>
                      {starting === p.slug
                        ? <EcoMateLoader size="sm" className="text-white dark:text-white" />
                        : 'Connect'}
                    </Button>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              Auto-sync runs hourly. Use Sync now on an ad account for an immediate pull;
              last synced is shown per connection and per ad account.
            </p>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={showDisconnected}
                onCheckedChange={(v) => setShowDisconnected(v === true)}
                aria-label="Show disconnected connections"
              />
              Show disconnected{hiddenDisconnected > 0 ? ` (${hiddenDisconnected} hidden)` : ''}
            </label>
          </div>

          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Platform</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="hidden md:table-cell">Ad accounts</TableHead>
                    <TableHead className="hidden md:table-cell">Token expiry</TableHead>
                    <TableHead className="hidden lg:table-cell">Last sync</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoading && (
                    <TableRow><TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                      Loading…
                    </TableCell></TableRow>
                  )}
                  {isError && (
                    <TableRow><TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                      Could not load connections.{' '}
                      <button type="button" className="text-primary underline" onClick={() => refetch()}>
                        Retry
                      </button>
                    </TableCell></TableRow>
                  )}
                  {!isLoading && !isError && visibleConnections.length === 0 && (
                    <TableRow><TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                      {(data ?? []).length === 0
                        ? 'No connections yet — connect a platform to start syncing.'
                        : 'No active connections. Turn on Show disconnected to see disconnected ones.'}
                    </TableCell></TableRow>
                  )}
                  {visibleConnections.map((c) => {
                    const state = connectionState(c)
                    const badge = STATE_BADGE[state]
                    const slug = c.platform.slug
                    const canReconnect =
                      state !== 'connected' && isOAuthPlatform(slug) && oauthEnabledSlugs.has(slug) && providerIncluded(slug)
                    return (
                      <TableRow key={c.id}>
                        <TableCell>
                          <p className="text-sm font-medium">{c.name || c.platform.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {oauthPlatformLabel(slug)} · connected {fmtDate(c.createdAt)}
                          </p>
                        </TableCell>
                        <TableCell>
                          <Badge variant={badge.variant}>{badge.label}</Badge>
                          {state === 'error' && c.lastError && (
                            <p className="mt-1 max-w-56 truncate text-xs text-destructive" title={c.lastError}>
                              {c.lastError}
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="hidden text-sm md:table-cell">{c._count?.adAccounts ?? '—'}</TableCell>
                        <TableCell className="hidden text-sm md:table-cell">{fmtDate(c.tokenExpiry)}</TableCell>
                        <TableCell className="hidden text-sm lg:table-cell">{fmtDate(c.lastSyncAt)}</TableCell>
                        <TableCell>
                          <div className="flex justify-end gap-1">
                            {canManage && canReconnect && (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={starting !== null}
                                onClick={() => startOAuth(slug as OAuthPlatformSlug, c.id)}
                              >
                                {starting === slug ? 'Redirecting…' : 'Reconnect'}
                              </Button>
                            )}
                            {canManage && state !== 'disconnected' && (
                              <Button variant="outline" size="sm" onClick={() => setConfirm({ kind: 'disconnect', connection: c })}>
                                Disconnect
                              </Button>
                            )}
                            {/* Full delete only for a brand-new connection with no
                                EcoMate activity; anything else is disconnect-only. */}
                            {canManage && canFullyDeleteConnection(c) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`Delete ${c.name || c.platform.name} connection`}
                                title="Delete (brand-new, no activity)"
                                onClick={() => setConfirm({ kind: 'remove', connection: c })}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <p className="text-xs text-muted-foreground">
            Tokens are encrypted at rest and only decrypted for outbound platform API calls.
            Disconnect keeps historical data but stops syncs and hides the connection from
            this list (Show disconnected brings it back). Delete is only available for a
            brand-new connection with no EcoMate activity.
            {!canManage && ' You have view-only access — connect, disconnect and delete need Manage Ad Accounts & Campaigns.'}
          </p>

          {canManage && providerIncluded('facebook') && (
          <Collapsible>
            <Card>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full items-center justify-between p-4 text-left text-sm font-medium"
                >
                  Advanced: connect Meta with an access token
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <CardContent className="space-y-3 pt-0">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <Label htmlFor="manual-name">Name</Label>
                      <Input
                        id="manual-name"
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        placeholder="Meta (production)"
                      />
                    </div>
                    <div>
                      <Label htmlFor="manual-token">Meta access token</Label>
                      <div className="flex gap-2">
                        <Input
                          id="manual-token"
                          type={showToken ? 'text' : 'password'}
                          value={form.metaAccessToken}
                          onChange={(e) => setForm({ ...form, metaAccessToken: e.target.value })}
                          placeholder="EAAG…"
                          autoComplete="off"
                        />
                        <Button
                          variant="outline"
                          size="icon"
                          aria-label={showToken ? 'Hide token' : 'Show token'}
                          onClick={() => setShowToken(!showToken)}
                        >
                          {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </Button>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">
                      Requires ads_read + business_management + read_insights. Validated immediately with the Meta Graph API.
                    </p>
                    <Button
                      size="sm"
                      disabled={!form.name || !form.metaAccessToken || createMut.isPending}
                      onClick={() => createMut.mutate()}
                    >
                      {createMut.isPending
                        ? <EcoMateLoader size="sm" className="text-white dark:text-white" />
                        : 'Connect'}
                    </Button>
                  </div>
                </CardContent>
              </CollapsibleContent>
            </Card>
          </Collapsible>
          )}
        </div>
      </Main>

      {pendingId && (
        <OAuthAccountPicker
          pendingId={pendingId}
          onClose={() => setPendingId(null)}
          onConnected={() => { setPendingId(null); invalidate() }}
        />
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.kind === 'remove' ? 'Delete connection?' : 'Disconnect connection?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === 'remove'
                ? `This permanently deletes the ${confirm.connection.name || confirm.connection.platform.name} connection. Delete is only allowed because it is brand-new with no EcoMate activity — nothing has been synced or attributed through it.`
                : `Syncs for ${confirm?.connection.name || confirm?.connection.platform.name} will stop and it will be hidden from the main list (Show disconnected brings it back). All historical data is kept and you can reconnect later. Connections with EcoMate activity can only be disconnected, never deleted.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={confirmPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={confirmPending}
              onClick={(e) => {
                e.preventDefault()
                if (!confirm) return
                if (confirm.kind === 'remove') removeMut.mutate(confirm.connection.id)
                else disconnectMut.mutate(confirm.connection.id)
              }}
            >
              {confirmPending ? 'Working…' : confirm?.kind === 'remove' ? 'Delete' : 'Disconnect'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function OAuthAccountPicker({
  pendingId,
  onClose,
  onConnected,
}: {
  pendingId: string
  onClose: () => void
  onConnected: () => void
}) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const { data: pending, isLoading, isError, refetch } = useQuery({
    queryKey: ['marketing-oauth-pending', pendingId],
    queryFn: () => marketingApi.connections.oauthPending(pendingId).then((r) => r.data),
    retry: false,
  })

  const accounts = pending?.accounts ?? []
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return accounts
    return accounts.filter(
      (a) => a.name.toLowerCase().includes(q) || a.providerAccountId.toLowerCase().includes(q),
    )
  }, [accounts, search])
  const selectableVisible = visible.filter((a) => !a.alreadyConnected)

  const completeMut = useMutation({
    mutationFn: () => marketingApi.connections.oauthComplete({ pendingId, accountIds: [...selected] }),
    onSuccess: (res: any) => {
      const connected = res?.data?.connected?.length ?? selected.size
      const reEnabled = res?.data?.reEnabled?.length ?? 0
      const skipped = res?.data?.skipped ?? []
      toast.success(
        reEnabled > 0
          ? `Connected ${connected} ad account${connected === 1 ? '' : 's'} (${reEnabled} re-enabled, history kept)`
          : `Connected ${connected} ad account${connected === 1 ? '' : 's'}`,
      )
      if (skipped.length) {
        toast.error(
          `Skipped ${skipped.length}: ${skipped.map((x: any) => `${x.providerAccountId} (${x.reason})`).join('; ')}`,
        )
      }
      onConnected()
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Could not connect the selected accounts')),
  })

  const toggle = (id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const title = pending?.platform
    ? `Select ${oauthPlatformLabel(pending.platform)} ad accounts`
    : 'Select ad accounts'

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>

        {isLoading && <p className="py-6 text-center text-sm text-muted-foreground">Loading ad accounts…</p>}
        {isError && (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Could not load ad accounts — the authorization may have expired.{' '}
            <button type="button" className="text-primary underline" onClick={() => refetch()}>
              Retry
            </button>
          </p>
        )}
        {!isLoading && !isError && accounts.length === 0 && (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No ad accounts were returned for this authorization.
          </p>
        )}

        {accounts.length > 0 && (
          <div className="space-y-2">
            {accounts.length > 5 && (
              <div className="relative">
                <Search className="absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search ad accounts"
                  className="pl-8"
                  aria-label="Search ad accounts"
                />
              </div>
            )}
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{selected.size} selected</span>
              <span className="flex gap-2">
                <button
                  type="button"
                  className="text-primary underline"
                  onClick={() => setSelected(new Set(selectableVisible.map((a) => a.providerAccountId)))}
                >
                  Select all
                </button>
                <button type="button" className="text-primary underline" onClick={() => setSelected(new Set())}>
                  Clear
                </button>
              </span>
            </div>
            {accounts.some((a) => a.canReEnable) && (
              <p className="text-xs text-muted-foreground">
                Disconnected accounts can be re-enabled here — their history is kept, nothing is duplicated.
              </p>
            )}
            <div className="max-h-80 space-y-1 overflow-y-auto">
              {visible.map((a) => (
                <label
                  key={a.providerAccountId}
                  className={`flex items-center gap-3 rounded-[4px] border px-3 py-2 ${
                    a.alreadyConnected ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/50'
                  }`}
                >
                  <Checkbox
                    checked={selected.has(a.providerAccountId)}
                    disabled={a.alreadyConnected}
                    onCheckedChange={(v) => toggle(a.providerAccountId, v === true)}
                    aria-label={`Connect ${a.name}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{a.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {a.providerAccountId}
                      {a.currency ? ` · ${a.currency}` : ''}
                      {a.timezone ? ` · ${a.timezone}` : ''}
                    </span>
                  </span>
                  {a.alreadyConnected
                    ? <Badge variant="muted">Already connected</Badge>
                    : a.canReEnable
                      ? <Badge variant="outline">Disconnected — re-enable</Badge>
                      : a.status && <Badge variant="outline">{a.status}</Badge>}
                </label>
              ))}
              {visible.length === 0 && (
                <p className="py-4 text-center text-sm text-muted-foreground">No accounts match your search.</p>
              )}
            </div>
            {pending?.expiresAt && (
              <p className="text-xs text-muted-foreground">
                This authorization expires {fmtDate(pending.expiresAt)}.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={completeMut.isPending}>Cancel</Button>
          <Button
            disabled={selected.size === 0 || completeMut.isPending}
            onClick={() => completeMut.mutate()}
          >
            {completeMut.isPending
              ? <EcoMateLoader size="sm" className="text-white dark:text-white" />
              : `Connect ${selected.size || ''} account${selected.size === 1 ? '' : 's'}`.trim()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
