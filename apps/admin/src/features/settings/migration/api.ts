import { apiClient } from '@/lib/api-client'

export interface MigrationJob {
  id: string
  direction: 'export' | 'import' | string
  mode: string
  transport: string
  phase: string
  progress?: number | null
  errorMessage?: string | null
  createdAt: string
  completedAt?: string | null
}

export interface IssuedMigrationLink {
  jobId: string
  linkId: string
  /** Shown exactly once; only its hash is stored server-side. */
  token: string
  expiresAt: string
  validityHours: number
}

export const tenantMigrationApi = {
  list: () =>
    apiClient
      .get<{ items: MigrationJob[] }>('/tenant-migration')
      .then((r) => r.data.items ?? []),

  create: (body: {
    direction: 'export' | 'import'
    mode: 'replace' | 'merge'
    transport: 'online' | 'file'
    validityHours: number
  }) =>
    apiClient
      .post<IssuedMigrationLink>('/tenant-migration', body)
      .then((r) => r.data),

  extend: (linkId: string, validityHours: number) =>
    apiClient
      .post(`/tenant-migration/links/${encodeURIComponent(linkId)}/extend`, {
        validityHours,
      })
      .then((r) => r.data),

  revoke: (linkId: string) =>
    apiClient
      .post(`/tenant-migration/links/${encodeURIComponent(linkId)}/revoke`)
      .then((r) => r.data),
}

export interface ExportResult { jobId: string; bytes: number; sha256: string; chunkBytes: number; chunks: number }
export interface PackageChunk { jobId: string; index: number; chunks: number; totalBytes: number; sha256: string; dataBase64: string }
export interface UploadStatus { jobId: string; totalBytes: number; chunkBytes: number; received: number[]; missing: number[]; complete: boolean }

export const migrationDataApi = {
  claim: (token: string) =>
    apiClient.post('/tenant-migration/claim', { token }).then((r) => r.data),
  exportPackage: (jobId: string, passphrase: string) =>
    apiClient.post<ExportResult>(`/tenant-migration/${jobId}/export`, { passphrase }).then((r) => r.data),
  packageChunk: (jobId: string, index: number) =>
    apiClient.get<PackageChunk>(`/tenant-migration/${jobId}/package/chunks/${index}`).then((r) => r.data),
  uploadChunk: (jobId: string, body: { index: number; totalBytes: number; sha256: string; dataBase64: string }) =>
    apiClient.post(`/tenant-migration/${jobId}/upload/chunks`, body).then((r) => r.data),
  uploadStatus: (jobId: string) =>
    apiClient.get<UploadStatus>(`/tenant-migration/${jobId}/upload`).then((r) => r.data),
  importPackage: (jobId: string, passphrase: string, mode: 'replace' | 'merge') =>
    apiClient.post(`/tenant-migration/${jobId}/import`, { passphrase, mode }).then((r) => r.data),
  rollback: (jobId: string) =>
    apiClient.post(`/tenant-migration/${jobId}/rollback`).then((r) => r.data),
}
