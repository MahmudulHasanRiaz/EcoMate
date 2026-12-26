import { useState, type MouseEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AlertTriangle,
  DatabaseBackup,
  Download,
  Lock,
  LockOpen,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { useFeatures } from '@/context/features-provider'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  isActiveBackup,
  tenantBackupApi,
  type BackupScope,
  type TenantBackup,
} from './api'

function errorMessage(err: unknown, fallback: string): string {
  const axiosErr = err as {
    response?: { data?: { message?: string | string[] } }
  }
  const message = axiosErr?.response?.data?.message
  if (typeof message === 'string' && message) return message
  if (Array.isArray(message) && message.length > 0) return message.join(', ')
  return fallback
}

function formatSize(fileSize: TenantBackup['fileSize']): string {
  const bytes = typeof fileSize === 'string' ? Number(fileSize) : fileSize
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  )
  const value = bytes / 1024 ** i
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`
}

function formatDate(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

/** Active longer than this with no completion = stale/stuck (audit: "Running 7%" for days). */
const STALE_AFTER_MS = 30 * 60 * 1000

function isStaleBackup(backup: TenantBackup, now: number): boolean {
  if (!isActiveBackup(backup)) return false
  const started = new Date(backup.createdAt).getTime()
  return Number.isFinite(started) && now - started > STALE_AFTER_MS
}

function scopeLabel(scope: string): string {
  if (scope === 'db_only') return 'Database only'
  if (scope === 'db_files') return 'Database + files'
  return scope
}

function statusBadge(status: string, stale = false) {
  const normalized = status.toLowerCase()
  const variant =
    normalized === 'completed'
      ? 'success'
      : normalized === 'failed' || normalized === 'error'
        ? 'danger'
        : normalized === 'running' || normalized === 'restoring'
          ? 'info'
          : normalized === 'pending'
            ? 'warning'
            : 'muted'
  const label = stale
    ? 'Stale — not progressing'
    : normalized
      ? normalized.charAt(0).toUpperCase() + normalized.slice(1)
      : 'Unknown'
  return <Badge variant={stale ? 'danger' : variant}>{label}</Badge>
}

/** Progress arrives as a percent; tolerate a 0–1 fraction too. */
function progressPercent(progress?: number | null): number | null {
  if (progress == null || !Number.isFinite(progress)) return null
  const percent =
    progress > 0 && progress < 1 ? progress * 100 : progress
  return Math.min(100, Math.max(0, Math.round(percent)))
}

export function BackupSettings() {
  // The route already redirects without db_backup, but the entitlements
  // store hydrates from a localStorage cache — this component-level
  // check is the belt-and-braces layer for a stale cache, and it keeps
  // the query from firing (the API 403s without the feature). Same
  // pattern as SMTP settings.
  const { hasFeature, loading: featuresLoading } = useFeatures()
  const hasBackup = hasFeature('db_backup')
  const queryClient = useQueryClient()
  const [scope, setScope] = useState<BackupScope>('db_only')
  const [restoreTarget, setRestoreTarget] = useState<TenantBackup | null>(null)
  const [confirmSlug, setConfirmSlug] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<TenantBackup | null>(null)

  const {
    data: backups,
    isLoading,
    isError,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['tenant-backups'],
    queryFn: tenantBackupApi.list,
    enabled: !featuresLoading && hasBackup,
    // Poll only while something is genuinely in flight; a stale row
    // (stuck for days) must not keep the page polling forever.
    refetchInterval: (query) =>
      query.state.data?.some((b) => isActiveBackup(b) && !isStaleBackup(b, Date.now()))
        ? 3_000
        : false,
  })

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['tenant-backups'] })

  const createMut = useMutation({
    mutationFn: (nextScope: BackupScope) => tenantBackupApi.create(nextScope),
    onSuccess: async () => {
      toast.success('Backup started')
      await invalidate()
    },
    onError: (err) => toast.error(errorMessage(err, 'Failed to start backup')),
  })

  const downloadMut = useMutation({
    mutationFn: (id: string) => tenantBackupApi.downloadTicket(id),
    onSuccess: (ticket) => {
      if (!ticket?.url) {
        toast.error('Download link was not provided')
        return
      }
      // The ticket URL is short-lived and single-purpose; navigate to it
      // so the browser handles the file download.
      window.location.assign(ticket.url)
    },
    onError: (err) =>
      toast.error(errorMessage(err, 'Failed to prepare download')),
  })

  const lockMut = useMutation({
    mutationFn: ({ id, locked }: { id: string; locked: boolean }) =>
      tenantBackupApi.setLocked(id, locked),
    onSuccess: async (_data, { locked }) => {
      toast.success(locked ? 'Backup locked' : 'Backup unlocked')
      await invalidate()
    },
    onError: (err) => toast.error(errorMessage(err, 'Failed to update lock')),
  })

  const restoreMut = useMutation({
    mutationFn: ({ id, slug }: { id: string; slug: string }) =>
      tenantBackupApi.restore(id, slug),
    onSuccess: async () => {
      toast.success('Restore started')
      setRestoreTarget(null)
      setConfirmSlug('')
      await invalidate()
    },
    onError: (err) => toast.error(errorMessage(err, 'Failed to start restore')),
  })

  const deleteMut = useMutation({
    mutationFn: (id: string) => tenantBackupApi.remove(id),
    onSuccess: async () => {
      toast.success('Backup deleted')
      setDeleteTarget(null)
      await invalidate()
    },
    onError: (err) => toast.error(errorMessage(err, 'Failed to delete backup')),
  })

  if (featuresLoading) {
    return (
      <div className='flex min-h-[200px] items-center justify-center'>
        <EcoMateLoader size='md' />
      </div>
    )
  }

  if (!hasBackup) {
    return (
      <div className='w-full space-y-4 pb-8'>
        <h2 className='text-2xl font-bold tracking-tight'>Backup</h2>
        <Separator />
        <div className='flex items-start gap-3 rounded-lg border border-dashed p-4'>
          <Lock className='mt-0.5 h-5 w-5 shrink-0 text-muted-foreground' />
          <div className='space-y-1'>
            <p className='text-sm font-medium'>Backup is not available</p>
            <p className='text-sm text-muted-foreground'>
              Database backup is not included in your current plan.
            </p>
            <Button size='sm' className='mt-2' asChild>
              <Link to='/mon/settings/plan'>Upgrade plan</Link>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const busyId =
    (downloadMut.isPending && downloadMut.variables) ||
    (lockMut.isPending && lockMut.variables?.id) ||
    (restoreMut.isPending && restoreMut.variables?.id) ||
    (deleteMut.isPending && deleteMut.variables) ||
    null

  return (
    <div className='w-full space-y-4 pb-8'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='text-2xl font-bold tracking-tight'>Backup</h2>
        </div>
        <div className='flex items-center gap-2'>
          <Select
            value={scope}
            onValueChange={(value: string) => setScope(value as BackupScope)}
          >
            <SelectTrigger
              size='sm'
              className='w-40'
              aria-label='Backup scope'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='db_only'>Database only</SelectItem>
              <SelectItem value='db_files'>Database + files</SelectItem>
            </SelectContent>
          </Select>
          <Button
            size='sm'
            onClick={() => createMut.mutate(scope)}
            disabled={createMut.isPending}
          >
            {createMut.isPending ? (
              <EcoMateLoader size='sm' className='text-white dark:text-white' />
            ) : (
              <DatabaseBackup className='h-4 w-4' />
            )}
            Create backup
          </Button>
        </div>
      </div>
      <Separator />

      {isLoading ? (
        <div className='space-y-2'>
          <Skeleton className='h-9 w-full' />
          <Skeleton className='h-9 w-full' />
          <Skeleton className='h-9 w-full' />
        </div>
      ) : isError && !backups ? (
        <div className='flex flex-wrap items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4'>
          <AlertTriangle className='h-5 w-5 shrink-0 text-destructive' />
          <div className='min-w-0 flex-1'>
            <p className='text-sm font-medium'>Could not load backups</p>
            <p className='text-sm text-muted-foreground'>
              {errorMessage(error, 'Something went wrong. Please try again.')}
            </p>
          </div>
          <Button
            size='sm'
            variant='outline'
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            Retry
          </Button>
        </div>
      ) : !backups || backups.length === 0 ? (
        <div className='flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-10 text-center'>
          <DatabaseBackup className='h-8 w-8 text-muted-foreground' />
          <p className='text-sm font-medium'>No backups yet</p>
          <p className='max-w-sm text-sm text-muted-foreground'>
            Create your first backup to protect your store data. Database
            only is faster; database + files also includes uploaded media.
          </p>
        </div>
      ) : (
        <>
          {isError && (
            <p className='flex items-center gap-2 text-sm text-destructive'>
              <AlertTriangle className='h-4 w-4 shrink-0' />
              {errorMessage(error, 'Could not refresh backups.')}
            </p>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Created</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className='text-right'>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {backups.map((backup) => {
                const status = backup.status.toLowerCase()
                const active = isActiveBackup(backup)
                const completed = status === 'completed'
                const percent = progressPercent(backup.progress)
                const stale = isStaleBackup(backup, Date.now())
                const busy = busyId === backup.id
                return (
                  <TableRow key={backup.id}>
                    <TableCell>
                      <div>{formatDate(backup.createdAt)}</div>
                      {(backup.type && backup.type !== 'manual') ||
                      backup.expiresAt ? (
                        <div className='text-xs text-muted-foreground'>
                          {backup.type && backup.type !== 'manual'
                            ? `${backup.type.charAt(0).toUpperCase()}${backup.type.slice(1)}`
                            : null}
                          {backup.type &&
                          backup.type !== 'manual' &&
                          backup.expiresAt
                            ? ' · '
                            : null}
                          {backup.expiresAt
                            ? `Expires ${formatDate(backup.expiresAt)}`
                            : null}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>{scopeLabel(backup.scope)}</TableCell>
                    <TableCell>{formatSize(backup.fileSize)}</TableCell>
                    <TableCell className='whitespace-normal'>
                      <div className='flex items-center gap-1.5'>
                        {statusBadge(backup.status, stale)}
                        {backup.locked && (
                          <Lock
                            className='h-3.5 w-3.5 text-muted-foreground'
                            aria-label='Locked'
                          />
                        )}
                      </div>
                      {stale && (
                        <p className='mt-1 max-w-64 text-xs text-destructive'>
                          This backup has not progressed since{' '}
                          {formatDate(backup.createdAt)}. It does not block
                          sign-in or orders — retry with a new backup, or
                          delete this one.
                        </p>
                      )}
                      {active && !stale && (
                        <div className='mt-1.5 w-36 space-y-1'>
                          <div
                            className='h-1.5 overflow-hidden rounded-full bg-muted'
                            role='progressbar'
                            aria-valuenow={percent ?? undefined}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <div
                              className='h-full rounded-full bg-primary transition-all'
                              style={{ width: `${percent ?? 5}%` }}
                            />
                          </div>
                          <p className='text-xs text-muted-foreground'>
                            {[backup.stage, percent != null ? `${percent}%` : null]
                              .filter(Boolean)
                              .join(' · ') || 'Working…'}
                          </p>
                        </div>
                      )}
                      {backup.errorMessage && (
                        <p className='mt-1 max-w-64 text-xs text-destructive'>
                          {backup.errorMessage}
                        </p>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className='flex items-center justify-end gap-0.5'>
                        {(stale || status === 'failed' || status === 'error') && (
                          <Button
                            size='sm'
                            variant='outline'
                            className='h-8 px-2 text-xs'
                            disabled={createMut.isPending}
                            onClick={() =>
                              createMut.mutate(
                                backup.scope === 'db_files'
                                  ? 'db_files'
                                  : 'db_only',
                              )
                            }
                          >
                            Retry backup
                          </Button>
                        )}
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-8 w-8 p-0'
                          title='Download'
                          aria-label='Download backup'
                          disabled={!completed || busy}
                          onClick={() => downloadMut.mutate(backup.id)}
                        >
                          <Download className='h-4 w-4' />
                        </Button>
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-8 w-8 p-0'
                          title={backup.locked ? 'Unlock' : 'Lock'}
                          aria-label={
                            backup.locked ? 'Unlock backup' : 'Lock backup'
                          }
                          disabled={(active && !stale) || busy}
                          onClick={() =>
                            lockMut.mutate({
                              id: backup.id,
                              locked: !backup.locked,
                            })
                          }
                        >
                          {backup.locked ? (
                            <LockOpen className='h-4 w-4' />
                          ) : (
                            <Lock className='h-4 w-4' />
                          )}
                        </Button>
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-8 w-8 p-0'
                          title='Restore'
                          aria-label='Restore backup'
                          disabled={!completed || busy}
                          onClick={() => {
                            setConfirmSlug('')
                            setRestoreTarget(backup)
                          }}
                        >
                          <RotateCcw className='h-4 w-4' />
                        </Button>
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-8 w-8 p-0 text-destructive hover:text-destructive'
                          title={
                            backup.locked
                              ? 'Unlock before deleting'
                              : 'Delete'
                          }
                          aria-label='Delete backup'
                          disabled={(active && !stale) || backup.locked || busy}
                          onClick={() => setDeleteTarget(backup)}
                        >
                          <Trash2 className='h-4 w-4' />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </>
      )}

      <AlertDialog
        open={restoreTarget !== null}
        onOpenChange={(open: boolean) => {
          if (!open && !restoreMut.isPending) {
            setRestoreTarget(null)
            setConfirmSlug('')
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore this backup?</AlertDialogTitle>
            <AlertDialogDescription>
              This replaces your current store data with the backup from{' '}
              {restoreTarget ? formatDate(restoreTarget.createdAt) : ''}.
              Data created after this backup (orders, customers, stock
              movements) will be lost. A snapshot of your current data is
              taken before the restore
              starts, so you can go back if needed. Connected services and
              saved secrets (for example payment, courier and email
              settings) may need to be reconnected after restoring.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className='space-y-1.5'>
            <Label htmlFor='backup-restore-slug'>
              Type your store slug to confirm
            </Label>
            <Input
              id='backup-restore-slug'
              value={confirmSlug}
              onChange={(e) => setConfirmSlug(e.target.value)}
              placeholder='your-store-slug'
              autoComplete='off'
              autoCapitalize='none'
              autoCorrect='off'
              spellCheck={false}
              disabled={restoreMut.isPending}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoreMut.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={!confirmSlug.trim() || restoreMut.isPending}
              onClick={(e: MouseEvent<HTMLButtonElement>) => {
                // Keep the dialog open until the request settles; it
                // closes on success and stays for correction on error.
                e.preventDefault()
                if (restoreTarget) {
                  restoreMut.mutate({
                    id: restoreTarget.id,
                    slug: confirmSlug.trim(),
                  })
                }
              }}
            >
              {restoreMut.isPending ? 'Starting restore…' : 'Restore'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open: boolean) => {
          if (!open && !deleteMut.isPending) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this backup?</AlertDialogTitle>
            <AlertDialogDescription>
              The backup from{' '}
              {deleteTarget ? formatDate(deleteTarget.createdAt) : ''} will
              be permanently deleted. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMut.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className='bg-destructive text-white hover:bg-destructive/90'
              disabled={deleteMut.isPending}
              onClick={(e: MouseEvent<HTMLButtonElement>) => {
                e.preventDefault()
                if (deleteTarget) deleteMut.mutate(deleteTarget.id)
              }}
            >
              {deleteMut.isPending ? 'Deleting…' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
