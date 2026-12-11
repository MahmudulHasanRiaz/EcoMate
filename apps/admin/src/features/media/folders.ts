/**
 * Media Library folders — client-side mirror of the backend rules
 * (`apps/backend/src/media/media-folders.ts`, Slice 2 `storage-keys.ts`).
 * Pure functions only, so they are unit-testable without a browser.
 * The server is always the authority: every path here is re-validated
 * by `normalizeFolder` on write.
 *
 * Storage layout shown to the tenant:
 *   tenants/<tenantId>/<category>/<custom-folders…>/<file>
 * `Media.folder` is the path below `tenants/<tenantId>/`; '' is the
 * library root. Built-in category roots: products, branding, inbox.
 * Custom folders nest under the tenant root (or under a category).
 */

export const MEDIA_CATEGORIES = [
  { id: 'products', label: 'Product images' },
  { id: 'branding', label: 'Branding' },
  { id: 'inbox', label: 'Inbox attachments' },
  { id: 'general', label: 'General' },
] as const

export type MediaCategoryId = (typeof MEDIA_CATEGORIES)[number]['id']

export const BUILTIN_CATEGORY_IDS = new Set<string>([
  'products',
  'branding',
  'inbox',
])

const RESERVED_FOLDER_SEGMENTS = new Set([
  't',
  'tenants',
  'uploads',
  'api',
  'derivatives',
  'backups',
  'courier-settlement',
  'private-local',
  'private-r2',
])

export const MAX_FOLDER_DEPTH = 5

export type MediaFolderNode = {
  path: string
  name: string
  parent: string
  depth: number
  builtin: boolean
  fileCount: number
  totalCount: number
}

/** Normalise a folder path, or return null when it is invalid. */
export function normalizeFolderPath(value: unknown): string | null {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/\\/g, '/')
  if (raw === '' || raw === '/') return ''
  const segments = raw.split('/').filter((s) => s !== '')
  if (segments.length === 0) return ''
  if (segments.length > MAX_FOLDER_DEPTH) return null
  for (const segment of segments) {
    if (
      segment.length < 1 ||
      segment.length > 64 ||
      segment === '.' ||
      segment === '..' ||
      segment !== segment.trim() ||
      !/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(segment) ||
      /[.-]$/.test(segment)
    ) {
      return null
    }
  }
  if (RESERVED_FOLDER_SEGMENTS.has(segments[0].toLowerCase())) return null
  return segments.join('/')
}

/** Human-readable reason a folder path is invalid, or null when valid. */
export function folderError(value: unknown): string | null {
  if (normalizeFolderPath(value) !== null) return null
  if (typeof value !== 'string' || value.trim() === '') {
    return 'Enter a folder name'
  }
  return 'Use letters, numbers, spaces, "-" and "_", up to 5 levels deep'
}

/** Category of a folder path ('' root ⇒ `general`). */
export function categoryOfFolder(folder: string | null | undefined): MediaCategoryId {
  const first = (folder ?? '').split('/')[0]
  if (BUILTIN_CATEGORY_IDS.has(first)) return first as MediaCategoryId
  return 'general'
}

/** Category of a media row (folder wins, else attachment types). */
export function categoryOfMedia(
  folder: string | null | undefined,
  attachments?: { entityType: string }[] | null,
): MediaCategoryId {
  const fromFolder = categoryOfFolder(folder)
  if (fromFolder !== 'general') return fromFolder
  for (const att of attachments ?? []) {
    if (
      att.entityType === 'product' ||
      att.entityType === 'combo' ||
      att.entityType === 'category' ||
      att.entityType === 'variant'
    ) {
      return 'products'
    }
    if (att.entityType === 'storefront') return 'branding'
  }
  return 'general'
}

/**
 * Display path for a stored media URL:
 *   /api/files?key=tenants%2F<uuid>%2Fproducts%2Fx.png
 *     → tenants/<uuid>/products/x.png
 *   /uploads/t/<uuid>/products/x.png (legacy) → same
 *   /uploads/<flat-file> → tenants/<tenantId>/general/<file> (when known)
 * Foreign URLs are returned unchanged.
 */
export function storageDisplayPath(
  url: string | null | undefined,
  tenantId?: string | null,
): string {
  if (!url) return ''
  let key: string | null = null
  if (url.startsWith('/api/files?')) {
    try {
      const params = new URL(url, 'http://localhost').searchParams
      key = params.get('key')
    } catch {
      return url
    }
  } else if (url.startsWith('/uploads/')) {
    key = url.slice('/uploads/'.length)
  } else {
    try {
      const parsed = new URL(url)
      if (parsed.pathname.startsWith('/uploads/')) {
        key = decodeURIComponent(parsed.pathname.slice('/uploads/'.length))
      } else if (parsed.pathname === '/api/files') {
        key = parsed.searchParams.get('key')
      } else {
        const parts = parsed.pathname.split('/').filter(Boolean)
        const at = parts.findIndex(
          (p, i) =>
            (p === 'tenants' || p === 't') &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              parts[i + 1] ?? '',
            ),
        )
        if (at >= 0) key = decodeURIComponent(parts.slice(at).join('/'))
      }
    } catch {
      return url
    }
  }
  if (!key) return url
  const tenantMatch = key.match(
    /^tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/i,
  )
  if (tenantMatch) return `tenants/${tenantMatch[1]}/${tenantMatch[2]}`
  const legacyMatch = key.match(
    /^t\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/i,
  )
  if (legacyMatch) return `tenants/${legacyMatch[1]}/${legacyMatch[2]}`
  if (tenantId) return `tenants/${tenantId}/general/${key}`
  return key
}

/** Breadcrumb segments for a folder path: [{ label, path }]. */
export function folderCrumbs(folder: string): { label: string; path: string }[] {
  if (!folder) return []
  const parts = folder.split('/')
  return parts.map((_, i) => ({
    label: parts[i],
    path: parts.slice(0, i + 1).join('/'),
  }))
}

/**
 * Build the sidebar tree from the flat folder list the API returns.
 * Children are sorted with built-in categories first, then by name.
 */
export function buildFolderTree(folders: MediaFolderNode[]): MediaFolderNode[] {
  const byPath = new Map(folders.map((f) => [f.path, f]))
  const roots: MediaFolderNode[] = []
  for (const folder of folders) {
    if (!folder.parent || !byPath.has(folder.parent)) roots.push(folder)
  }
  const rank = (f: MediaFolderNode) => (f.builtin ? 0 : 1)
  roots.sort(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name),
  )
  return roots
}

/** Direct children of `parent` in the flat folder list. */
export function folderChildren(
  folders: MediaFolderNode[],
  parent: string,
): MediaFolderNode[] {
  return folders
    .filter((f) => f.parent === parent)
    .sort(
      (a, b) =>
        (a.builtin ? 0 : 1) - (b.builtin ? 0 : 1) ||
        a.name.localeCompare(b.name),
    )
}
