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
