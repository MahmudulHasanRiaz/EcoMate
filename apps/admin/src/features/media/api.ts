import { apiClient } from '@/lib/api-client'
import type { MediaFolderNode } from './folders'

export interface MediaResponse {
  id: string
  filename: string
  url: string
  mimeType: string
  size: number
  alt?: string | null
  width?: number | null
  height?: number | null
  hash?: string | null
  sourceUrl?: string | null
  processingStatus?: 'UPLOADED' | 'PROCESSING' | 'READY' | 'FAILED' | null
  derivativeManifest?: Record<string, string> | null
  blurUrl?: string | null
  /** Folder path below tenants/<tenantId>/, '' = library root. */
  folder?: string
  /** Built-in category: products, branding, inbox or general. */
  category?: string
  createdAt: string
  attachments?: { entityType: string; entityId: string }[]
  _count?: { attachments: number }
}

export type { MediaFolderNode }

export interface FolderListResponse {
  folders: MediaFolderNode[]
  rootFileCount: number
}

export interface PaginatedResponse<T> {
  data: T[]
  meta: { total: number; page: number; perPage: number; totalPages: number }
}

export interface UploadResult {
  id: string
  url: string
  filename: string
  size: number
  mimeType: string
}

export interface BulkUploadEntry extends Partial<UploadResult> {
  ok: boolean
  error?: string
  originalname: string
}

export const mediaApi = {
  list: (query?: {
    page?: number
    perPage?: number
    search?: string
    type?: string
    attached?: string
    folder?: string
    category?: string
  }) =>
    apiClient.get<PaginatedResponse<MediaResponse>>('/media', { params: query }),
  folders: () => apiClient.get<FolderListResponse>('/media/folders'),
  createFolder: (path: string) =>
    apiClient.post<{ path: string }>('/media/folders', { path }),
  renameFolder: (from: string, to: string) =>
    apiClient.patch<{ path: string }>('/media/folders', { from, to }),
  deleteFolder: (path: string) =>
    apiClient.delete<{ message: string }>('/media/folders', {
      params: { path },
    }),
  moveMedia: (id: string, folder: string) =>
    apiClient.patch<MediaResponse>(`/media/${id}/move`, { folder }),
  renameMedia: (id: string, filename: string) =>
    apiClient.patch<MediaResponse>(`/media/${id}/rename`, { filename }),
  get: (id: string) => apiClient.get<MediaResponse>(`/media/${id}`),
  getAttachments: (id: string) =>
    apiClient.get<{ entityType: string; entityId: string; entityName: string }[]>(
      `/media/${id}/attachments`,
    ),
  updateMeta: (id: string, dto: { alt?: string }) =>
    apiClient.patch<MediaResponse>(`/media/${id}`, dto),
  delete: (id: string, force = false) =>
    apiClient.delete(`/media/${id}${force ? '?force=true' : ''}`),
  bulkDelete: (ids: string[]) =>
    apiClient.post<{ succeeded: number; failed: number }>('/media/bulk-delete', { ids }),
  migrateOrphans: () =>
    apiClient.post<{ scanned: number; migrated: number; failed: number }>(
      '/media/migrate-orphans',
    ),
  reprocess: (id: string) =>
    apiClient.post<void>(`/media/${id}/reprocess`),
  reprocessFailed: (batchSize?: number) =>
    apiClient.post<{ queued: number }>('/media/reprocess-failed', { batchSize }),
  backfill: (batchSize?: number) =>
    apiClient.post<{ queued: number }>('/media/backfill', { batchSize }),
  recoverStuck: (sinceMinutes?: number) =>
    apiClient.post<{ recovered: number }>('/media/recover-stuck', { sinceMinutes }),
}

export const uploadApi = {
  file: (
    file: File,
    opts?: {
      filename?: string
      alt?: string
      /** Folder the file is uploaded into ('' = library root). */
      folder?: string
      onProgress?: (pct: number) => void
    },
  ) => {
    const fd = new FormData()
    // Folder first: multipart fields arrive in order, and the bulk
    // endpoint reads `folder` before the files.
    if (opts?.folder !== undefined) fd.append('folder', opts.folder)
    fd.append('file', file)
    if (opts?.filename) fd.append('filename', opts.filename)
    if (opts?.alt) fd.append('alt', opts.alt)
    return apiClient.post<UploadResult>('/upload/image', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      // Uploads ride on whatever network the client has — a 15s default
      // timeout silently kills large/slow uploads. Give each file 2 minutes.
      timeout: 120_000,
      onUploadProgress: opts?.onProgress
        ? (e) => {
            if (e.total) opts.onProgress!(Math.round((e.loaded / e.total) * 100))
          }
        : undefined,
    })
  },
  bulk: (files: File[], folder?: string) => {
    const fd = new FormData()
    if (folder !== undefined) fd.append('folder', folder)
    for (const f of files) fd.append('files', f)
    return apiClient.post<{ data: BulkUploadEntry[] }>('/upload/images', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300_000,
    })
  },
  fromUrl: (
    url: string,
    opts?: { filename?: string; alt?: string; folder?: string },
  ) =>
    apiClient.post<UploadResult>('/upload/from-url', {
      url,
      filename: opts?.filename,
      alt: opts?.alt,
      folder: opts?.folder,
    }),
}


const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * Human-readable file label, or '' when the value carries no real name.
 * Filenames arrive as bare names, paths (`uploads/<uuid>.jpg`), URLs, or
 * `<uuid>-photo.jpg`; alt text is sometimes the UUID itself. Shared by the
 * Media Library and the media picker so neither shows raw UUID filenames.
 */
export function cleanMediaName(value: unknown): string {
  if (typeof value !== 'string') return ''
  let name = value.trim().split(/[?#]/)[0]
  try { name = decodeURIComponent(name) } catch { /* keep raw */ }
  name = name.split(/[\\/]/).filter(Boolean).pop() ?? ''
  name = name.replace(new RegExp(`^${UUID_RE.source}[-_]?`, 'i'), '')
  if (UUID_RE.test(name)) {
    name = name.replace(new RegExp(UUID_RE.source, 'gi'), '').replace(/^[-_.\s]+/, '').replace(/[-_\s]+(?=\.)/, '')
  }
  if (!name || /^\.[a-z0-9]+$/i.test(name)) return ''
  if (/^(files?|uploads?|media|image|photo|untitled)(\.[a-z0-9]+)?$/i.test(name)) return ''
  if (/^[0-9a-f]{16,}(\.[a-z0-9]+)?$/i.test(name)) return '' // bare hash name
  return name
}

export function mediaDisplayName(m: { filename?: unknown; alt?: unknown; url?: unknown } | null | undefined): string {
  return cleanMediaName(m?.filename) || cleanMediaName(m?.alt) || cleanMediaName(m?.url) || 'Image'
}

export { appUrl as mediaUrl } from '@/lib/utils'
