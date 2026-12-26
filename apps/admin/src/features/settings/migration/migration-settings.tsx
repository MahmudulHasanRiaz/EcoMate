import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowRightLeft, Copy, Download, Link2Off, Upload } from 'lucide-react'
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
  migrationDataApi,
  tenantMigrationApi,
  type IssuedMigrationLink,
  type MigrationJob,
} from './api'

const VALIDITY = [1, 6, 12, 24, 72]

const ENUM_LABELS: Record<string, string> = {
  export: 'Export',
  import: 'Import',
  replace: 'Replace',
  merge: 'Merge',
  online: 'Online',
  file: '.ecomate file',
}

function enumLabel(value: string): string {
  return (
    ENUM_LABELS[value] ??
    value.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
  )
}

function errorMessage(err: unknown, fallback: string): string {
  const message = (
    err as { response?: { data?: { message?: string | string[] } } }
  )?.response?.data?.message
  if (typeof message === 'string' && message) return message
  if (Array.isArray(message) && message.length > 0) return message.join(', ')
  return fallback
}

const CHUNK_BYTES = 8 * 1024 * 1024

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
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
  const [passphrase, setPassphrase] = useState('')
  const [busyJob, setBusyJob] = useState<string | null>(null)
  const [progress, setProgress] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const uploadJobRef = useRef<string | null>(null)

  // Redeem: a migration link lands here as #code=<token>. Claim it once,
  // then strip the code from the URL so it never sits in history/screenshots.
  useEffect(() => {
    const match = window.location.hash.match(/code=([^&]+)/)
    if (!match) return
    const token = decodeURIComponent(match[1])
    window.history.replaceState(null, '', window.location.pathname)
    migrationDataApi
      .claim(token)
      .then(() => {
        toast.success('Migration link redeemed')
        queryClient.invalidateQueries({ queryKey: ['tenant-migration'] })
      })
      .catch((err) =>
        toast.error(errorMessage(err, 'Could not redeem migration link')),
      )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
    ? `${window.location.origin}/admin/mon/settings/migration#code=${encodeURIComponent(issued.token)}`
    : null

  async function downloadFile(job: MigrationJob) {
    if (!passphrase) return toast.error('Enter the package passphrase first')
    setBusyJob(job.id)
    try {
      const meta = await migrationDataApi.exportPackage(job.id, passphrase)
      const parts: Uint8Array[] = []
      for (let i = 0; i < meta.chunks; i++) {
        setProgress(`Downloading chunk ${i + 1}/${meta.chunks}`)
        const chunk = await migrationDataApi.packageChunk(job.id, i)
        const bytes = base64ToBytes(chunk.dataBase64)
        if ((await sha256Hex(bytes)) !== chunk.sha256)
          throw new Error(`Chunk ${i} checksum mismatch`)
        parts.push(bytes)
      }
      const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: 'application/octet-stream' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `store-migration-${job.id}.ecomate`
      a.click()
      URL.revokeObjectURL(url)
      toast.success('.ecomate file downloaded')
      queryClient.invalidateQueries({ queryKey: ['tenant-migration'] })
    } catch (err) {
      toast.error(errorMessage(err, 'Download failed'))
    } finally {
      setBusyJob(null)
      setProgress('')
    }
  }

  async function uploadFile(job: MigrationJob, file: File) {
    if (!passphrase) return toast.error('Enter the package passphrase first')
    setBusyJob(job.id)
    try {
      const buf = new Uint8Array(await file.arrayBuffer())
      const chunks = Math.ceil(buf.length / CHUNK_BYTES)
      // Resume: skip chunks the server already holds for this total size.
      let received = new Set<number>()
      try {
        const status = await migrationDataApi.uploadStatus(job.id)
        if (status.totalBytes === buf.length) received = new Set(status.received)
      } catch { /* first upload */ }
      for (let i = 0; i < chunks; i++) {
        if (received.has(i)) continue
        setProgress(`Uploading chunk ${i + 1}/${chunks}`)
        const slice = buf.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)
        await migrationDataApi.uploadChunk(job.id, {
          index: i,
          totalBytes: buf.length,
          sha256: await sha256Hex(slice),
          dataBase64: bytesToBase64(slice),
        })
      }
      setProgress('Importing…')
      await migrationDataApi.importPackage(job.id, passphrase, mode)
      toast.success('Migration imported')
      queryClient.invalidateQueries({ queryKey: ['tenant-migration'] })
    } catch (err) {
      toast.error(errorMessage(err, 'Upload/import failed'))
    } finally {
      setBusyJob(null)
      setProgress('')
    }
  }

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center gap-2">
        <ArrowRightLeft size={18} />
        <h2 className="text-base font-semibold">Migration</h2>
        <Badge variant="secondary">Super Admin only</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        Only the store Super Admin can run a migration. Set the package
        passphrase first — it encrypts the .ecomate file and is required
        to download or import it.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor="migration-passphrase">1. Package passphrase</Label>
        <input
          id="migration-passphrase"
          type="password"
          autoComplete="new-password"
          className="h-9 rounded-[4px] border bg-transparent px-2 text-sm"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder="Encrypts the .ecomate file"
        />
        {progress ? <span className="text-sm text-muted-foreground">{progress}</span> : null}
      </div>
      <p className="text-sm font-medium">2. Choose direction and create the link</p>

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

      <input
        ref={fileRef}
        type="file"
        accept=".ecomate,application/octet-stream"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          const job = jobs.data?.find((j) => j.id === uploadJobRef.current)
          e.target.value = ''
          if (file && job) void uploadFile(job, file)
        }}
      />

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
              <Badge variant="outline">{enumLabel(job.direction)}</Badge>
              <Badge variant="outline">{enumLabel(job.mode)}</Badge>
              <Badge variant="outline">{enumLabel(job.transport)}</Badge>
              <Badge>{enumLabel(job.phase)}</Badge>
              <span className="text-muted-foreground">
                {new Date(job.createdAt).toLocaleString()}
              </span>
              {job.errorMessage ? (
                <span className="text-destructive">{job.errorMessage}</span>
              ) : null}
              <span className="ml-auto flex gap-2">
                <Button size="sm" variant="outline" className="rounded-[4px]"
                  disabled={busyJob === job.id || !passphrase}
                  title={passphrase ? undefined : 'Enter the package passphrase first'}
                  onClick={() => void downloadFile(job)}>
                  <Download size={14} /> Download .ecomate
                </Button>
                <Button size="sm" variant="outline" className="rounded-[4px]"
                  disabled={busyJob === job.id || !passphrase}
                  title={passphrase ? undefined : 'Enter the package passphrase first'}
                  onClick={() => { uploadJobRef.current = job.id; fileRef.current?.click() }}>
                  <Upload size={14} /> Upload &amp; import
                </Button>
                <Button size="sm" variant="outline" className="rounded-[4px]"
                  disabled={busyJob === job.id}
                  onClick={() => migrationDataApi.rollback(job.id)
                    .then(() => { toast.success('Rolled back'); queryClient.invalidateQueries({ queryKey: ['tenant-migration'] }) })
                    .catch((err) => toast.error(errorMessage(err, 'Rollback failed')))}>
                  Rollback
                </Button>
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
