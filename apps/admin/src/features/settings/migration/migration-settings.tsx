import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowRightLeft, Copy, Link2Off } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  tenantMigrationApi,
  type IssuedMigrationLink,
} from './api'

const VALIDITY = [1, 6, 12, 24, 72]

function errorMessage(err: unknown, fallback: string): string {
  const message = (
    err as { response?: { data?: { message?: string | string[] } } }
  )?.response?.data?.message
  if (typeof message === 'string' && message) return message
  if (Array.isArray(message) && message.length > 0) return message.join(', ')
  return fallback
}

/**
 * Store migration beside Backup. Super Admin only (server-enforced);
 * the feature is default locked in every plan and unlocked per
 * subscription from the console — this page never renders without it.
 */
export function MigrationSettings() {
  const queryClient = useQueryClient()
  const [direction, setDirection] = useState<'export' | 'import'>('export')
  const [mode, setMode] = useState<'replace' | 'merge'>('replace')
  const [transport, setTransport] = useState<'online' | 'file'>('online')
  const [validityHours, setValidityHours] = useState(12)
  const [issued, setIssued] = useState<IssuedMigrationLink | null>(null)

  const jobs = useQuery({
    queryKey: ['tenant-migration'],
    queryFn: tenantMigrationApi.list,
  })

  const create = useMutation({
    mutationFn: () =>
      tenantMigrationApi.create({ direction, mode, transport, validityHours }),
    onSuccess: (link) => {
      setIssued(link)
      queryClient.invalidateQueries({ queryKey: ['tenant-migration'] })
    },
    onError: (err) =>
      toast.error(errorMessage(err, 'Could not create migration link')),
  })

  const revoke = useMutation({
    mutationFn: (linkId: string) => tenantMigrationApi.revoke(linkId),
    onSuccess: () => {
      setIssued(null)
      toast.success('Migration link revoked')
      queryClient.invalidateQueries({ queryKey: ['tenant-migration'] })
    },
    onError: (err) =>
      toast.error(errorMessage(err, 'Could not revoke migration link')),
  })

  const migrationUrl = issued
    ? `${window.location.origin}/mon/settings/migration#code=${encodeURIComponent(issued.token)}`
    : null

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center gap-2">
        <ArrowRightLeft size={18} />
        <h2 className="text-base font-semibold">Migration</h2>
        <Badge variant="secondary">Super Admin only</Badge>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label>Direction</Label>
          <Select
            value={direction}
            onValueChange={(v) => setDirection(v as 'export' | 'import')}
          >
            <SelectTrigger className="rounded-[4px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="export">Export this store</SelectItem>
              <SelectItem value="import">Import into this store</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Mode</Label>
          <Select
            value={mode}
            onValueChange={(v) => setMode(v as 'replace' | 'merge')}
          >
            <SelectTrigger className="rounded-[4px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="replace">Replace (default)</SelectItem>
              <SelectItem value="merge">Merge</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Transport</Label>
          <Select
            value={transport}
            onValueChange={(v) => setTransport(v as 'online' | 'file')}
          >
            <SelectTrigger className="rounded-[4px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="online">Online live</SelectItem>
              <SelectItem value="file">.ecomate file</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Link validity</Label>
          <Select
            value={String(validityHours)}
            onValueChange={(v) => setValidityHours(Number(v))}
          >
            <SelectTrigger className="rounded-[4px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {VALIDITY.map((h) => (
                <SelectItem key={h} value={String(h)}>
                  {h} hours
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <Button
        className="rounded-[4px]"
        disabled={create.isPending}
        onClick={() => create.mutate()}
      >
        {create.isPending ? 'Creating…' : 'Create migration link'}
      </Button>

      {issued && migrationUrl ? (
        <div className="space-y-2 rounded-[4px] border p-3">
          <p className="text-sm">
            Single-use link, expires{' '}
            {new Date(issued.expiresAt).toLocaleString()}. Copy it now — it is
            shown only once.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="max-w-full break-all text-xs">{migrationUrl}</code>
            <Button
              size="sm"
              variant="outline"
              className="rounded-[4px]"
              onClick={() => {
                navigator.clipboard.writeText(migrationUrl)
                toast.success('Migration link copied')
              }}
            >
              <Copy size={14} /> Copy
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="rounded-[4px]"
              disabled={revoke.isPending}
              onClick={() => revoke.mutate(issued.linkId)}
            >
              <Link2Off size={14} /> Revoke
            </Button>
          </div>
        </div>
      ) : null}

      <div className="space-y-2">
        {jobs.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : jobs.isError ? (
          <p className="text-sm text-destructive">
            {errorMessage(jobs.error, 'Could not load migrations')}
          </p>
        ) : (jobs.data?.length ?? 0) === 0 ? (
          <p className="text-sm text-muted-foreground">No migrations yet.</p>
        ) : (
          jobs.data!.map((job) => (
            <div
              key={job.id}
              className="flex flex-wrap items-center gap-2 rounded-[4px] border p-3 text-sm"
            >
              <Badge variant="outline">{job.direction}</Badge>
              <Badge variant="outline">{job.mode}</Badge>
              <Badge variant="outline">{job.transport}</Badge>
              <Badge>{job.phase}</Badge>
              <span className="text-muted-foreground">
                {new Date(job.createdAt).toLocaleString()}
              </span>
              {job.errorMessage ? (
                <span className="text-destructive">{job.errorMessage}</span>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
