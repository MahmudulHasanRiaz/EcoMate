import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Megaphone, Trash2 } from 'lucide-react'
import {
  marketingApi, fmtDate, apiErrorMessage, connectionState,
  attributionFeatureFor,
  canFullyDeleteAdAccount, isActivityConflict, isDisconnectedAdAccount,
  type AdAccountResponse,
} from './api'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Table, TableHeader, TableRow, TableHead, TableBody, TableCell,
} from '@/components/ui/table'
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogAction, AlertDialogCancel,
} from '@/components/ui/alert-dialog'
import { Link } from '@tanstack/react-router'
import { MarketingAccessGate, useMarketingAccess } from './access'

export function MarketingAdAccounts() {
  return (
    <MarketingAccessGate title="Ad Accounts">
      <MarketingAdAccountsPage />
    </MarketingAccessGate>
  )
}

function MarketingAdAccountsPage() {
  const [page, setPage] = useState(1)
  const [showDisconnected, setShowDisconnected] = useState(false)
  const { canManage } = useMarketingAccess()
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const entitlementsLoaded = useEntitlementsStore((s) => s.loaded)
  // Per-provider micro: sync/discover disabled without it (history
  // and disconnect stay available). Loading = render normally.
  const providerIncluded = (slug: string) => {
    const feature = attributionFeatureFor(slug)
    return !feature || !entitlementsLoaded || hasFeature(feature)
  }
  const perPage = 10

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['marketing-ad-accounts', page, showDisconnected],
    queryFn: () =>
      marketingApi.adAccounts.list({ page, perPage, includeDisconnected: showDisconnected }).then(r => r.data),
  })
  // Disconnected accounts keep history but stay out of the main list
  // unless asked for (Boss 2026-12-09); filtered client-side too so this
  // holds even before the backend honours includeDisconnected.
  const accounts = (data?.data ?? []).filter(
    (a) => showDisconnected || !isDisconnectedAdAccount(a),
  )
  const totalPages = data?.totalPages ?? 1

  const { data: connections } = useQuery({
    queryKey: ['marketing-connections-list'],
    queryFn: () => marketingApi.connections.list().then(r => r.data),
  })

  const queryClient = useQueryClient()
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [discoveringId, setDiscoveringId] = useState<string | null>(null)
  const [removing, setRemoving] = useState<{ account: AdAccountResponse; kind: 'delete' | 'disconnect' } | null>(null)

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['marketing-ad-accounts'] })
    queryClient.invalidateQueries({ queryKey: ['marketing-connections'] })
    queryClient.invalidateQueries({ queryKey: ['marketing-connections-list'] })
  }

  const syncAccount = async (id: string) => {
    setSyncingId(id)
    try {
      await marketingApi.adAccounts.sync(id)
      toast.success('Sync started')
      invalidate()
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Sync failed'))
    } finally {
      setSyncingId(null)
    }
  }

  const discover = async (connectionId: string) => {
    setDiscoveringId(connectionId)
    try {
      const res = await marketingApi.adAccounts.discover(connectionId)
      toast.success(`Discovered ${(res.data as any)?.discovered ?? 0} account(s)`)
      invalidate()
    } catch (e: any) {
      toast.error(apiErrorMessage(e, 'Discover failed — check the connection'))
    } finally {
      setDiscoveringId(null)
    }
  }

  const removeMut = useMutation({
    mutationFn: (id: string) => marketingApi.adAccounts.remove(id),
    onSuccess: (res: any) => {
      toast.success(
        res?.data?.deleted === false
          ? 'Ad account disconnected — it has EcoMate activity, so history is kept'
          : 'Ad account deleted',
      )
      setRemoving(null); invalidate()
    },
    onError: (e: any) => {
      // Activity appeared since the list loaded: delete refused (409).
      // Offer disconnect instead — history stays, account hides.
      if (isActivityConflict(e) && removing) {
        toast.error('This ad account has EcoMate activity, so it cannot be deleted. Disconnect it instead — history is kept.')
        setRemoving({ account: removing.account, kind: 'disconnect' })
        invalidate()
        return
      }
      toast.error(apiErrorMessage(e, 'Delete failed'))
    },
  })

  const disconnectMut = useMutation({
    mutationFn: (id: string) => marketingApi.adAccounts.disconnect(id),
    onSuccess: () => {
      toast.success('Ad account disconnected — history kept, hidden from the main list')
      setRemoving(null)
      invalidate()
    },
    onError: (e: any) => toast.error(apiErrorMessage(e, 'Disconnect failed')),
  })

  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <Megaphone className="h-5 w-5" />
          <h1 className="text-lg font-semibold">Ad Accounts</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Auto-sync runs hourly. Sync now pulls campaigns and spend immediately;
            last synced is shown per account.
            {!canManage && ' You have view-only access — sync, discover and disconnect need Manage Ad Accounts & Campaigns.'}
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={showDisconnected}
              onCheckedChange={(v) => { setShowDisconnected(v === true); setPage(1) }}
              aria-label="Show disconnected ad accounts"
            />
            Show disconnected
          </label>
        </div>
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Account</TableHead>
                    <TableHead>Platform</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Last sync</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoading && <TableRow><TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">Loading…</TableCell></TableRow>}
                  {isError && !data && (
                    <TableRow><TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">
                      Could not load ad accounts.{' '}
                      <button type="button" className="text-primary underline" onClick={() => refetch()}>Retry</button>
                    </TableCell></TableRow>
                  )}
                  {!isLoading && !isError && accounts.length === 0 && (
                    <TableRow><TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">
                      {showDisconnected
                        ? 'No ad accounts yet. Add manually or click Discover on a connection.'
                        : 'No active ad accounts. Turn on Show disconnected to see disconnected ones, or add/discover an account.'}
                    </TableCell></TableRow>
                  )}
                  {accounts.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell>
                        <p className="font-medium">{a.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {a.providerAccountId} · {a.currency}
                          {(a.connection.name ?? a.connection.platform?.name) ? ` · via ${a.connection.name ?? a.connection.platform?.name}` : ''}
                        </p>
                      </TableCell>
                      <TableCell>{a.connection.platform.name}</TableCell>
                      <TableCell>
                        <Badge variant={a.syncStatus?.status === 'error' ? 'destructive' : a.isActive ? 'default' : 'secondary'}>
                          {a.syncStatus?.status === 'error' ? 'error' : a.isActive ? a.status : 'inactive'}
                        </Badge>
                        {a.syncStatus?.status === 'running' && (
                          <span className="ml-1 text-xs text-muted-foreground">{a.syncStatus.stage}…</span>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">{fmtDate(a.lastSyncAt)}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          {canManage && !isDisconnectedAdAccount(a) && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={
                                syncingId === a.id ||
                                !providerIncluded(a.connection.platform.slug)
                              }
                              onClick={() => syncAccount(a.id)}
                            >
                              {syncingId === a.id ? 'Syncing…' : 'Sync now'}
                            </Button>
                          )}
                          {/* Delete only when brand-new with no EcoMate activity;
                              otherwise disconnect-only (history kept). */}
                          {canManage && !isDisconnectedAdAccount(a) && (
                            canFullyDeleteAdAccount(a) ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`Delete ${a.name}`}
                                title="Delete (brand-new, no activity)"
                                onClick={() => setRemoving({ account: a, kind: 'delete' })}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            ) : (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setRemoving({ account: a, kind: 'disconnect' })}
                              >
                                Disconnect
                              </Button>
                            )
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="flex items-center justify-between border-t p-3">
                <p className="text-sm text-muted-foreground">
                  Page {page} of {totalPages} · {data?.total ?? 0} accounts
                </p>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Prev</Button>
                  <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next</Button>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-4 p-5">
              <div>
                <h3 className="font-medium">Sync an account</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Pull campaigns, ad sets, ads and daily spend from the connected platform.
                </p>
                {canManage && (
                  <Link to="/op/marketing/ad-accounts/manage">
                    <Button className="mt-3 w-full">Add / discover accounts</Button>
                  </Link>
                )}
              </div>
              <div className="border-t pt-4">
                <h3 className="font-medium">Connections ({connections?.length ?? 0})</h3>
                <div className="mt-2 space-y-2">
                  {(connections ?? []).map((c) => (
                    <div key={c.id} className="flex items-center justify-between gap-2 rounded-[4px] border px-3 py-2 text-sm">
                      <span className="min-w-0">
                        <span className="block truncate">{c.name || c.platform.name}</span>
                        <Badge
                          variant={connectionState(c) === 'connected' ? 'success' : connectionState(c) === 'disconnected' ? 'outline' : 'warning'}
                          className="mt-0.5"
                        >
                          {connectionState(c)}
                        </Badge>
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!canManage || discoveringId !== null || c.status !== 'connected' || !providerIncluded(c.platform.slug)}
                        onClick={() => discover(c.id)}
                      >
                        {discoveringId === c.id ? 'Discovering…' : 'Discover'}
                      </Button>
                    </div>
                  ))}
                  {(connections ?? []).length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      No connections. <Link to="/op/marketing/connections" className="text-primary underline">Connect a platform first</Link>.
                    </p>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      </Main>
      <AlertDialog open={removing !== null} onOpenChange={(open) => { if (!open) setRemoving(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {removing?.kind === 'delete' ? 'Delete ad account?' : 'Disconnect ad account?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.kind === 'delete'
                ? `${removing.account.name} will be permanently deleted. Delete is only allowed because it is brand-new with no EcoMate activity — no campaigns, spend or attribution are tied to it.`
                : `${removing?.account.name} will stop syncing and be hidden from the main list (Show disconnected brings it back). All historical campaigns, spend and attribution are kept. Ad accounts with EcoMate activity can only be disconnected, never deleted.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removeMut.isPending || disconnectMut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={removeMut.isPending || disconnectMut.isPending}
              onClick={(e) => {
                e.preventDefault()
                if (!removing) return
                if (removing.kind === 'delete') removeMut.mutate(removing.account.id)
                else disconnectMut.mutate(removing.account.id)
              }}
            >
              {removeMut.isPending || disconnectMut.isPending
                ? 'Working…'
                : removing?.kind === 'delete' ? 'Delete' : 'Disconnect'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
