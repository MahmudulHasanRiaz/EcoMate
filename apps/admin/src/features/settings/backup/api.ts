import { apiClient } from '@/lib/api-client'

export type BackupScope = 'db_only' | 'db_files'

export interface TenantBackup {
  id: string
  scope: BackupScope | string
  status: string
  progress?: number | null
  stage?: string | null
  /** Bytes; the API may serialize this as a string (bigint) or a number. */
  fileSize?: string | number | null
  checksum?: string | null
  locked?: boolean
  errorMessage?: string | null
  createdAt: string
  completedAt?: string | null
  expiresAt?: string | null
  type?: string | null
}

export interface DownloadTicket {
  url: string
  expiresAt?: string | null
}

const ACTIVE_STATUSES = new Set(['pending', 'running', 'restoring'])

export function isActiveBackup(backup: Pick<TenantBackup, 'status'>): boolean {
  return ACTIVE_STATUSES.has(backup.status.toLowerCase())
}

export const tenantBackupApi = {
  list: () =>
    apiClient
      .get<{ items: TenantBackup[] }>('/tenant-backup')
      .then((r) => r.data.items ?? []),

  create: (scope: BackupScope) =>
    apiClient.post('/tenant-backup', { scope }).then((r) => r.data),

  remove: (id: string) =>
    apiClient
      .delete(`/tenant-backup/${encodeURIComponent(id)}`)
      .then((r) => r.data),

  downloadTicket: (id: string) =>
    apiClient
      .post<DownloadTicket>(
        `/tenant-backup/${encodeURIComponent(id)}/download-ticket`,
      )
      .then((r) => r.data),

  restore: (id: string, confirmSlug: string) =>
    apiClient
      .post(`/tenant-backup/${encodeURIComponent(id)}/restore`, {
        confirmSlug,
      })
      .then((r) => r.data),

  setLocked: (id: string, locked: boolean) =>
    apiClient
      .post(`/tenant-backup/${encodeURIComponent(id)}/lock`, { locked })
      .then((r) => r.data),
}

/** Active longer than this with no completion = stale/stuck
 *  (audit: "Running 7%" since 19 Dec). Backend watchdog reaps at
 *  the same threshold; this mirrors it for display before reap. */
export const BACKUP_STALE_AFTER_MS = 30 * 60 * 1000

export function isStaleBackup(
  backup: Pick<TenantBackup, 'status' | 'createdAt'>,
  now: number,
): boolean {
  if (!isActiveBackup(backup)) return false
  const started = new Date(backup.createdAt).getTime()
  return Number.isFinite(started) && now - started > BACKUP_STALE_AFTER_MS
}
