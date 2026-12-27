import { readJson } from './api';

/**
 * Media library client helpers (console /media + MediaPicker).
 *
 * The API returns a `contentUrl` per asset — absolute when the API has
 * a public base configured (staging/production), otherwise the relative
 * path `/api/public/media/:id`. `resolveMediaUrl` turns the relative
 * form into an absolute URL against this console's API base, so <img>
 * srcs and copied URLs always work. The API base expression mirrors
 * auth.tsx (VITE_PLATFORM_API_URL || '/api') — keep them in sync.
 */

export type MediaKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'archive'
  | 'other';

export const MEDIA_KINDS: readonly MediaKind[] = [
  'image',
  'video',
  'audio',
  'document',
  'archive',
  'other',
];

export const MEDIA_KIND_LABELS: Record<MediaKind, string> = {
  image: 'Images',
  video: 'Video',
  audio: 'Audio',
  document: 'Documents',
  archive: 'Archives',
  other: 'Other',
};

export const MEDIA_KIND_MIMES: Record<MediaKind, readonly string[]> = {
  image: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'],
  video: ['video/mp4', 'video/webm'],
  audio: ['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/ogg'],
  document: ['application/pdf'],
  archive: ['application/zip', 'application/x-zip-compressed'],
  other: ['text/plain', 'text/csv'],
};

export function mediaKindOfMime(mime: string): MediaKind | null {
  const normalized = mime.trim().toLowerCase();
  for (const kind of MEDIA_KINDS) {
    if ((MEDIA_KIND_MIMES[kind] as readonly string[]).includes(normalized)) {
      return kind;
    }
  }
  return null;
}

/** accept attribute for a file input restricted to these kinds (empty = all library types). */
export function mediaAcceptForKinds(kinds?: MediaKind[]): string {
  const list = kinds && kinds.length > 0 ? kinds : [...MEDIA_KINDS];
  return list.flatMap((kind) => MEDIA_KIND_MIMES[kind]).join(',');
}

export interface MediaAsset {
  id: string;
  originalFilename: string;
  mimeType: string;
  kind: MediaKind;
  byteSize: number;
  checksumSha256: string;
  width: number | null;
  height: number | null;
  folder: string;
  tags: string[];
  driver: 'local' | 'r2';
  uploadedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  contentUrl: string;
}

export interface MediaListResponse {
  items: MediaAsset[];
  total: number;
  limit: number;
  offset: number;
}

export interface MediaStats {
  totalFiles: number;
  totalBytes: number;
  byKind: Record<MediaKind, { files: number; bytes: number }>;
  folderCount: number;
}

/**
 * The API builds `byKind` from only the kinds present (saas-api
 * filters zero kinds out), so a library with no images — or an older
 * API build that omits the field — arrives without `byKind.image`.
 * Reading it raw crashed the whole Media page (cycle-12 P0:
 * "Cannot read properties of undefined (reading 'image')").
 * Normalise at the fetch boundary: every kind always present.
 */
export function normalizeMediaStats(raw: unknown): MediaStats {
  const r = (raw ?? {}) as Partial<MediaStats>;
  const byKind = {} as MediaStats['byKind'];
  for (const kind of MEDIA_KINDS) {
    const entry = r.byKind?.[kind];
    byKind[kind] = {
      files: typeof entry?.files === 'number' ? entry.files : 0,
      bytes: typeof entry?.bytes === 'number' ? entry.bytes : 0,
    };
  }
  return {
    totalFiles: typeof r.totalFiles === 'number' ? r.totalFiles : 0,
    totalBytes: typeof r.totalBytes === 'number' ? r.totalBytes : 0,
    byKind,
    folderCount: typeof r.folderCount === 'number' ? r.folderCount : 0,
  };
}

export interface MediaStorageSettings {
  driver: 'local' | 'r2';
  localPath: string;
  driverSource: 'env' | 'setting';
  localPathSource: 'setting' | 'env' | 'default';
  publicBaseUrl: string;
  maxBytes: number;
}

export interface MediaUsageRef {
  type: 'branding' | 'landing-content';
  label: string;
  section?: string;
  key?: string;
  locale?: string;
}

export function apiBaseUrl(): string {
  return (import.meta.env.VITE_PLATFORM_API_URL || '/api').replace(/\/$/, '');
}

/**
 * Turn a media content URL into an absolute URL the browser can load.
 * Absolute URLs pass through; a relative `/api/...` path is resolved
 * against the console's API base (same-origin '/api' stays relative).
 */
export function resolveMediaUrl(contentUrl: string, apiBase?: string): string {
  if (/^https?:\/\//i.test(contentUrl)) return contentUrl;
  const base = (apiBase ?? apiBaseUrl()).replace(/\/api$/, '');
  if (!base) return contentUrl;
  return `${base}${contentUrl.startsWith('/') ? '' : '/'}${contentUrl}`;
}

/**
 * Like resolveMediaUrl, but always returns an ABSOLUTE URL. Fields that
 * store a URL for other consumers (branding logo/favicon — the landing
 * renders them from another origin and its isSafeLogoUrl only accepts
 * http(s)/data: URLs) must use this: a relative content path resolves
 * against the console's own origin, which serves /api through Caddy.
 */
export function resolveAbsoluteMediaUrl(
  contentUrl: string,
  apiBase = apiBaseUrl(),
  origin?: string,
): string {
  // The console always runs in a browser; the explicit `origin` param
  // exists so the node-environment unit tests can pin it (vitest runs
  // with environment: 'node', where window is undefined).
  const base =
    origin ??
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'http://localhost');
  return new URL(resolveMediaUrl(contentUrl, apiBase), base).toString();
}

/**
 * Custom-avatar <img> src for a platform user (StackMate M-23 pattern):
 * GET /api/public/avatar/:userId?k=<avatarKey>. The key rides as the
 * cache-buster, so a changed avatar is never served stale from the 1h
 * private cache. Null when the user has no custom photo — the Avatar
 * falls back to Gravatar, then initials.
 */
export function userAvatarUrl(
  user: { id: string; avatarKey?: string | null },
  apiBase?: string,
): string | null {
  if (!user.avatarKey) return null;
  return resolveMediaUrl(
    `/api/public/avatar/${user.id}?k=${encodeURIComponent(user.avatarKey)}`,
    apiBase,
  );
}

/** 'landing/hero' → 'landing / hero'; '' → 'Root'. */
export function folderLabel(folder: string): string {
  if (!folder) return 'Root';
  return folder.split('/').join(' / ');
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Build a media query string from filter state (skips empty values; arrays join with ','). */
export function mediaQueryString(filters: Record<
  string,
  string | string[] | number | undefined
>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length > 0) params.set(key, value.join(','));
      continue;
    }
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

export function fetchMediaList(
  api: ApiFetch,
  filters: {
    q?: string;
    kind?: string;
    folder?: string;
    mimes?: string[];
    limit?: number;
    offset?: number;
  },
): Promise<MediaListResponse> {
  // The API reads the MIME filter as `mime` (comma-separated).
  return api(
    `/media${mediaQueryString({
      q: filters.q,
      kind: filters.kind,
      folder: filters.folder,
      mime: filters.mimes?.join(','),
      limit: filters.limit,
      offset: filters.offset,
    })}`,
  ).then((r) => readJson<MediaListResponse>(r));
}

export function fetchMediaFolders(api: ApiFetch): Promise<string[]> {
  return api('/media/folders').then((r) => readJson<string[]>(r));
}

export function fetchMediaStats(api: ApiFetch): Promise<MediaStats> {
  return api('/media/stats')
    .then((r) => readJson<unknown>(r))
    .then(normalizeMediaStats);
}

export function fetchMediaUsage(
  api: ApiFetch,
  id: string,
): Promise<MediaUsageRef[]> {
  return api(`/media/${id}/usage`).then((r) => readJson<MediaUsageRef[]>(r));
}

export function fetchStorageSettings(
  api: ApiFetch,
): Promise<MediaStorageSettings> {
  return api('/media/storage').then((r) => readJson<MediaStorageSettings>(r));
}

/**
 * Upload one file (multipart). Folder + tags ride as query params —
 * the body is the file part. The shared auth fetch must NOT force a
 * JSON content-type on FormData (see auth.tsx).
 */
export function uploadMediaFile(
  api: ApiFetch,
  file: File,
  opts: { folder?: string; tags?: string[] } = {},
): Promise<MediaAsset> {
  const form = new FormData();
  form.append('file', file);
  const query = mediaQueryString({
    folder: opts.folder,
    tags: opts.tags,
  });
  return api(`/media${query}`, { method: 'POST', body: form }).then((r) =>
    readJson<MediaAsset>(r),
  );
}

/**
 * Import a public URL into the library (the picker's "upload from
 * URL"): the server downloads + content-verifies the file, so the
 * field stores a library asset — never the pasted hotlink itself.
 * `mimes` carries the opening field's type restriction server-side.
 */
export function importMediaFromUrl(
  api: ApiFetch,
  url: string,
  opts: { folder?: string; tags?: string[]; mimes?: string[] } = {},
): Promise<MediaAsset> {
  return api('/media/from-url', {
    method: 'POST',
    body: JSON.stringify({ url, ...opts }),
  }).then((r) => readJson<MediaAsset>(r));
}


// ── Tenant media (console operator view of a tenant's library) ────────
//
// The tenant library lives in the tenant runtime, not the platform DB:
// platform-api proxies it (GET /media/tenants/:tenantId/…) from the
// backend internal endpoint. The folder model is the tenant one
// (backend media-folders.ts): `Media.folder` is the path below
// `tenants/<tenantId>/`, '' is the library root, built-in roots are
// products / branding / inbox, everything else is `general`.
// Presentation paths are `tenants/<tenantId>/<folder>` (platform
// content is the sibling root `platform/<folder>`). Move is a logical
// move (folder column only — the URL never changes); rename is
// physical (storage object + URL change, refused while attached).
// Operator upload stays in the tenant's own admin.

export type TenantMediaKind = 'image' | 'video' | 'audio' | 'other';

/**
 * Canonical tenant categories (backend media-folders.ts): products /
 * branding / inbox, plus `general` for everything outside the
 * built-in roots (root files + custom top-level folders).
 */
export type TenantMediaCategory =
  | 'products'
  | 'branding'
  | 'inbox'
  | 'general';

export const TENANT_MEDIA_CATEGORIES: readonly TenantMediaCategory[] = [
  'products',
  'branding',
  'inbox',
  'general',
];

export const TENANT_MEDIA_CATEGORY_LABELS: Record<TenantMediaCategory, string> =
  {
    products: 'Product images',
    branding: 'System / store / branding',
    inbox: 'Inbox / live-chat attachments',
    general: 'General',
  };

export interface TenantMediaAsset {
  id: string;
  filename: string;
  url: string;
  mimeType: string;
  kind: TenantMediaKind;
  size: number;
  alt: string | null;
  width: number | null;
  height: number | null;
  createdAt: string;
  attachments: { entityType: string; entityId: string }[];
  attachedCount: number;
  category: TenantMediaCategory;
  /** Path below `tenants/<tenantId>/` ('' = library root). */
  folder: string;
  /** Presentation scope path: `tenants/<tenantId>/<folder>`. */
  scopePath: string;
}

export interface TenantMediaFolderNode {
  path: string;
  name: string;
  parent: string;
  depth: number;
  builtin: boolean;
  fileCount: number;
  totalCount: number;
}

export interface TenantMediaListResponse {
  data: TenantMediaAsset[];
  meta: { total: number; page: number; perPage: number; totalPages: number };
}

export interface TenantMediaFoldersResponse {
  folders: TenantMediaFolderNode[];
  rootFileCount: number;
  totalFiles: number;
  totalBytes: number;
  byKind: Record<TenantMediaKind, number>;
}

export function tenantMediaContentPath(tenantId: string, id: string): string {
  return `/media/tenants/${encodeURIComponent(tenantId)}/${encodeURIComponent(id)}/content`;
}

export function fetchTenantMediaList(
  api: ApiFetch,
  tenantId: string,
  filters: {
    q?: string;
    type?: string;
    category?: string;
    folder?: string;
    page?: number;
    perPage?: number;
  },
): Promise<TenantMediaListResponse> {
  return api(
    `/media/tenants/${encodeURIComponent(tenantId)}${mediaQueryString({
      q: filters.q,
      type: filters.type,
      category: filters.category,
      folder: filters.folder,
      page: filters.page,
      perPage: filters.perPage,
    })}`,
  ).then((r) => readJson<TenantMediaListResponse>(r));
}

export const TENANT_MEDIA_KINDS: readonly TenantMediaKind[] = [
  'image',
  'video',
  'audio',
  'other',
];

/** Same zero-kind omission as normalizeMediaStats — a tenant with no
 *  images (Canary, cycle-12) crashed Media → Tenants on
 *  `byKind.image`. Every kind/folder/total is defaulted here. */
export function normalizeTenantMediaFolders(
  raw: unknown,
): TenantMediaFoldersResponse {
  const r = (raw ?? {}) as Partial<TenantMediaFoldersResponse>;
  const byKind = {} as Record<TenantMediaKind, number>;
  for (const kind of TENANT_MEDIA_KINDS) {
    const value = r.byKind?.[kind];
    byKind[kind] = typeof value === 'number' ? value : 0;
  }
  return {
    folders: Array.isArray(r.folders) ? r.folders : [],
    rootFileCount: typeof r.rootFileCount === 'number' ? r.rootFileCount : 0,
    totalFiles: typeof r.totalFiles === 'number' ? r.totalFiles : 0,
    totalBytes: typeof r.totalBytes === 'number' ? r.totalBytes : 0,
    byKind,
  };
}

export function fetchTenantMediaFolders(
  api: ApiFetch,
  tenantId: string,
): Promise<TenantMediaFoldersResponse> {
  return api(`/media/tenants/${encodeURIComponent(tenantId)}/folders`)
    .then((r) => readJson<unknown>(r))
    .then(normalizeTenantMediaFolders);
}

export function fetchTenantMediaDetail(
  api: ApiFetch,
  tenantId: string,
  id: string,
): Promise<TenantMediaAsset> {
  return api(
    `/media/tenants/${encodeURIComponent(tenantId)}/${encodeURIComponent(id)}`,
  ).then((r) => readJson<TenantMediaAsset>(r));
}

export function renameTenantMediaAsset(
  api: ApiFetch,
  tenantId: string,
  id: string,
  filename: string,
): Promise<TenantMediaAsset> {
  return api(
    `/media/tenants/${encodeURIComponent(tenantId)}/${encodeURIComponent(id)}/rename`,
    { method: 'PATCH', body: JSON.stringify({ filename }) },
  ).then((r) => readJson<TenantMediaAsset>(r));
}

/**
 * Logical move (folder column only — the URL never changes, so
 * attached files keep working). `folder` '' = library root.
 */
export function moveTenantMediaAsset(
  api: ApiFetch,
  tenantId: string,
  id: string,
  folder: string,
): Promise<TenantMediaAsset> {
  return api(
    `/media/tenants/${encodeURIComponent(tenantId)}/${encodeURIComponent(id)}/move`,
    { method: 'PATCH', body: JSON.stringify({ folder }) },
  ).then((r) => readJson<TenantMediaAsset>(r));
}

export function deleteTenantMediaAsset(
  api: ApiFetch,
  tenantId: string,
  id: string,
  force = false,
): Promise<{ message: string }> {
  return api(
    `/media/tenants/${encodeURIComponent(tenantId)}/${encodeURIComponent(id)}${force ? '?force=true' : ''}`,
    { method: 'DELETE' },
  ).then((r) => readJson<{ message: string }>(r));
}

/**
 * Tenant bytes are NOT public, so thumbnails cannot be plain <img>
 * srcs: fetch the authenticated content endpoint and object-URL the
 * blob. Returns null when the fetch fails (the card falls back to a
 * kind icon).
 */
export async function fetchTenantMediaBlob(
  api: ApiFetch,
  tenantId: string,
  id: string,
): Promise<Blob | null> {
  try {
    const response = await api(tenantMediaContentPath(tenantId, id));
    if (!response.ok) return null;
    return await response.blob();
  } catch {
    return null;
  }
}

/** 'tenants/<id>/products/gallery' → 'products / gallery'; the tenant root → 'Root'. */
export function tenantScopeLabel(scopePath: string, tenantId: string): string {
  if (scopePath === `tenants/${tenantId}`) return 'Root';
  const prefix = `tenants/${tenantId}/`;
  const rest = scopePath.startsWith(prefix)
    ? scopePath.slice(prefix.length)
    : scopePath;
  return folderLabel(rest);
}

/** Category of a folder path ('' root ⇒ `general`). */
export function tenantCategoryOfFolder(
  folder: string | null | undefined,
): TenantMediaCategory {
  const first = (folder ?? '').split('/')[0];
  if (first === 'products' || first === 'branding' || first === 'inbox') {
    return first;
  }
  return 'general';
}

export interface FolderTreeNode {
  /** Display segment, e.g. 'products' or 'gallery'. */
  name: string;
  /** Full scope path, e.g. 'tenants/<id>/products/gallery'. */
  path: string;
  /** Category of this node. */
  category: TenantMediaCategory;
  /** Folder path below `tenants/<id>/` ('' = category root). */
  folder: string;
  fileCount: number;
  totalCount: number;
  builtin: boolean;
  children: FolderTreeNode[];
}

/**
 * Build the folder tree from the server's folder list
 * (Media.folder values + built-in roots + empty custom folders).
 * Category roots come first in TENANT_MEDIA_CATEGORIES order;
 * deeper nodes sort alphabetically.
 */
export function buildFolderTree(
  folders: TenantMediaFolderNode[],
  tenantId: string,
): FolderTreeNode[] {
  const prefix = `tenants/${tenantId}/`;
  const byPath = new Map<string, FolderTreeNode>();
  const roots: FolderTreeNode[] = [];
  const order = (name: string): number => {
    const idx = (TENANT_MEDIA_CATEGORIES as readonly string[]).indexOf(name);
    return idx === -1 ? TENANT_MEDIA_CATEGORIES.length : idx;
  };
  const sorted = [...folders].sort(
    (a, b) => a.depth - b.depth || a.path.localeCompare(b.path),
  );
  for (const folder of sorted) {
    const node: FolderTreeNode = {
      name: folder.name,
      path: `${prefix}${folder.path}`,
      category: tenantCategoryOfFolder(folder.path),
      folder: folder.path,
      fileCount: folder.fileCount,
      totalCount: folder.totalCount,
      builtin: folder.builtin,
      children: [],
    };
    byPath.set(folder.path, node);
    if (!folder.parent) {
      roots.push(node);
    } else {
      byPath.get(folder.parent)?.children.push(node);
    }
  }
  const sortNodes = (nodes: FolderTreeNode[]): FolderTreeNode[] =>
    [...nodes].sort(
      (a, b) => order(a.name) - order(b.name) || a.name.localeCompare(b.name),
    );
  const sortDeep = (node: FolderTreeNode): void => {
    node.children = sortNodes(node.children);
    node.children.forEach(sortDeep);
  };
  const sortedRoots = sortNodes(roots);
  sortedRoots.forEach(sortDeep);
  return sortedRoots;
}
