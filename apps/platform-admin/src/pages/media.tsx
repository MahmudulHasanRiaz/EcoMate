import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Building2,
  ChevronRight,
  Copy,
  FolderOpen,
  FolderTree,
  HardDrive,
  Image as ImageIcon,
  Images,
  LayoutGrid,
  List as ListIcon,
  Trash2,
  Upload,
} from 'lucide-react';
import { useAuth } from '../auth';
import { mediaKindIcon } from '../components/media-picker';
import {
  ConfirmDialog,
  EmptyState,
  ErrorNote,
  Modal,
  Pager,
  PageHeader,
  showListChrome,
  Skeleton,
  useToast,
} from '../components/ui';
import { errorMessage, readJson } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  buildFolderTree,
  deleteTenantMediaAsset,
  fetchMediaFolders,
  fetchMediaList,
  fetchMediaStats,
  fetchMediaUsage,
  fetchTenantMediaBlob,
  fetchTenantMediaFolders,
  fetchTenantMediaList,
  folderLabel,
  formatBytes,
  mediaAcceptForKinds,
  MEDIA_KIND_LABELS,
  MEDIA_KINDS,
  moveTenantMediaAsset,
  renameTenantMediaAsset,
  resolveMediaUrl,
  sortMedia,
  type MediaSort,
  TENANT_MEDIA_CATEGORIES,
  TENANT_MEDIA_CATEGORY_LABELS,
  tenantScopeLabel,
  uploadMediaFile,
  type FolderTreeNode,
  type MediaAsset,
  type MediaKind,
  type MediaStats,
  type MediaUsageRef,
  type TenantMediaAsset,
  type TenantMediaCategory,
  type TenantMediaFoldersResponse,
} from '../lib/media';
import type { Page, Tenant } from '../types';

/**
 * Console media library — two scopes, one page:
 * - Platform: the SaaS library itself (landing/branding files), scope
 *   path `platform/<folder>`. Full manage: upload, rename, move, tags,
 *   delete.
 * - Tenant: any tenant's library, scope path
 *   `tenants/<tenantId>/<folder>`. The folders are the tenant
 *   library's own (Media.folder, built-in roots products / branding /
 *   inbox, everything else `general`). This scope is browse + rename
 *   (physical — refused while attached) + logical move + delete.
 *   Upload stays in the tenant's own admin.
 */
interface DisplayAsset {
  id: string;
  originalFilename: string;
  mimeType: string;
  kind: MediaKind;
  byteSize: number;
  width: number | null;
  height: number | null;
  folder: string;
  createdAt: string;
  contentUrl: string;
}

const TENANT_KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'other'];

export function MediaPage() {
  const { api, session } = useAuth();
  const { pushToast } = useToast();
  const role = session?.user.role ?? '';
  const canManage = role === 'SUPERADMIN' || role === 'BILLING';

  const [scope, setScope] = useState<'platform' | 'tenant'>('platform');
  const [items, setItems] = useState<MediaAsset[]>([]);
  const [total, setTotal] = useState(0);
  const [folders, setFolders] = useState<string[]>([]);
  const [stats, setStats] = useState<MediaStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [sort, setSort] = useState<MediaSort>('newest');
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<MediaKind | ''>('');
  const [folder, setFolder] = useState('');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<MediaAsset | null>(null);
  const [usage, setUsage] = useState<MediaUsageRef[] | null>(null);
  // Distinct from an empty usage list: a failed check must not read
  // as "not used anywhere".
  const [usageError, setUsageError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<MediaAsset[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Detail edit state (rename / move / tags).
  const [editName, setEditName] = useState('');
  const [editFolder, setEditFolder] = useState('');
  const [newFolder, setNewFolder] = useState('');
  const [editTags, setEditTags] = useState('');

  // ── Tenant scope state ──────────────────────────────────────────
  const [tenantId, setTenantId] = useState('');
  const [tenantChoice, setTenantChoice] = useState<Tenant | null>(null);
  const [tenantQuery, setTenantQuery] = useState('');
  const [tenantOptions, setTenantOptions] = useState<Tenant[]>([]);
  const [tenantItems, setTenantItems] = useState<TenantMediaAsset[]>([]);
  const [tenantTotal, setTenantTotal] = useState(0);
  const [tenantFolders, setTenantFolders] =
    useState<TenantMediaFoldersResponse | null>(null);
  const [tenantCategory, setTenantCategory] = useState<
    TenantMediaCategory | ''
  >('');
  const [tenantFolder, setTenantFolder] = useState('');
  const [tenantDetail, setTenantDetail] = useState<TenantMediaAsset | null>(null);
  const [confirmTenantDelete, setConfirmTenantDelete] = useState<
    TenantMediaAsset[] | null
  >(null);
  const [editTenantName, setEditTenantName] = useState('');
  const [editTenantFolder, setEditTenantFolder] = useState('');
  const [newTenantFolder, setNewTenantFolder] = useState('');
  // Tenant bytes are not public: thumbnails are authenticated blob
  // fetches, object-URLed per asset (see lib/media fetchTenantMediaBlob).
  const thumbUrlsRef = useRef(new Map<string, string>());
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Tenant picker options (debounced search over /tenants).
  useEffect(() => {
    if (scope !== 'tenant') return;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ page: '1', limit: '10' });
      if (tenantQuery.trim()) params.set('search', tenantQuery.trim());
      api(`/tenants?${params.toString()}`)
        .then((r) => readJson<Page<Tenant>>(r))
        .then((result) => setTenantOptions(result.data ?? []))
        .catch((err) => {
          setTenantOptions([]);
          setError(`Tenant search failed: ${errorMessage(err)}`);
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [api, scope, tenantQuery]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (scope === 'tenant') {
        if (!tenantId) {
          setTenantItems([]);
          setTenantTotal(0);
          setTenantFolders(null);
          return;
        }
        const [list, folderData] = await Promise.all([
          fetchTenantMediaList(api, tenantId, {
            q: search || undefined,
            type: kind || undefined,
            category: tenantCategory || undefined,
            folder: tenantFolder || undefined,
            page,
            perPage: limit,
          }),
          fetchTenantMediaFolders(api, tenantId),
        ]);
        setTenantItems(list.data);
        setTenantTotal(list.meta.total);
        setTenantFolders(folderData);
        return;
      }
      const [list, folderList, nextStats] = await Promise.all([
        fetchMediaList(api, {
          q: search || undefined,
          kind: kind || undefined,
          folder: folder || undefined,
          limit,
          offset: (page - 1) * limit,
        }),
        fetchMediaFolders(api),
        fetchMediaStats(api),
      ]);
      setItems(list.items);
      setTotal(list.total);
      setFolders(folderList);
      setStats(nextStats);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [
    api,
    scope,
    tenantId,
    tenantCategory,
    tenantFolder,
    search,
    kind,
    folder,
    page,
    limit,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep the detail edit fields in sync with the open asset, and load
  // its usage info (where the file is referenced).
  useEffect(() => {
    if (!detail) {
      setUsage(null);
      setUsageError(null);
      return;
    }
    setEditName(detail.originalFilename);
    setEditFolder(detail.folder);
    setNewFolder('');
    setEditTags(detail.tags.join(', '));
    setUsage(null);
    setUsageError(null);
    fetchMediaUsage(api, detail.id)
      .then(setUsage)
      .catch((err) => {
        setUsage(null);
        setUsageError(errorMessage(err));
      });
  }, [detail, api]);

  useEffect(() => {
    if (!tenantDetail) return;
    setEditTenantName(tenantDetail.filename);
    setEditTenantFolder(tenantDetail.folder);
    setNewTenantFolder('');
  }, [tenantDetail]);

  // Fetch authenticated thumbnails for the visible tenant items.
  useEffect(() => {
    if (scope !== 'tenant' || !tenantId) return;
    let cancelled = false;
    const missing = tenantItems.filter(
      (asset) =>
        (asset.kind === 'image' || asset.kind === 'video') &&
        !thumbUrlsRef.current.has(asset.id),
    );
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (asset) => {
        const blob = await fetchTenantMediaBlob(api, tenantId, asset.id);
        if (!blob || cancelled) return;
        const url = URL.createObjectURL(blob);
        thumbUrlsRef.current.set(asset.id, url);
        setThumbUrls((prev) => ({ ...prev, [asset.id]: url }));
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [tenantItems, scope, api, tenantId]);

  // Revoke thumbnail object URLs when the tenant/scope changes.
  useEffect(
    () => () => {
      thumbUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      thumbUrlsRef.current.clear();
      setThumbUrls({});
    },
    [tenantId, scope],
  );

  async function handleFiles(files: FileList | File[] | null) {
    const list = files ? Array.from(files) : [];
    if (list.length === 0) return;
    setUploading(true);
    setError(null);
    let done = 0;
    for (const file of list) {
      try {
        await uploadMediaFile(api, file, { folder: folder || undefined });
        done += 1;
      } catch (err) {
        pushToast(errorMessage(err), 'error');
      }
    }
    setUploading(false);
    if (done > 0) {
      setNotice(
        done === 1 ? 'File uploaded to the library.' : `${done} files uploaded.`,
      );
      setSelectedIds(new Set());
      void load();
    }
  }

  async function copyUrl(asset: MediaAsset) {
    const url = resolveMediaUrl(asset.contentUrl);
    try {
      await navigator.clipboard.writeText(url);
      pushToast('URL copied to the clipboard.', 'success');
    } catch {
      // Clipboard API unavailable (permissions) — fall back to a
      // selectable prompt-free path: select the URL in the detail view.
      pushToast(`Copy the URL from the detail view: ${url}`, 'info');
    }
  }

  async function copyTenantUrl(asset: TenantMediaAsset) {
    try {
      await navigator.clipboard.writeText(asset.url);
      pushToast('URL copied to the clipboard.', 'success');
    } catch {
      pushToast(`Copy the URL from the detail view: ${asset.url}`, 'info');
    }
  }

  async function saveDetail(patch: {
    rename?: string;
    move?: string;
    tags?: string[];
  }) {
    if (!detail) return;
    setBusy(true);
    setError(null);
    try {
      let updated = detail;
      if (patch.rename !== undefined && patch.rename !== detail.originalFilename) {
        updated = await api(`/media/${detail.id}/rename`, {
          method: 'PATCH',
          body: JSON.stringify({ originalFilename: patch.rename }),
        }).then((r) => readJson<MediaAsset>(r));
      }
      if (patch.move !== undefined && patch.move !== detail.folder) {
        updated = await api(`/media/${detail.id}/move`, {
          method: 'PATCH',
          body: JSON.stringify({ folder: patch.move }),
        }).then((r) => readJson<MediaAsset>(r));
      }
      if (patch.tags !== undefined) {
        updated = await api(`/media/${detail.id}/tags`, {
          method: 'PATCH',
          body: JSON.stringify({ tags: patch.tags }),
        }).then((r) => readJson<MediaAsset>(r));
      }
      setDetail(updated);
      setNotice('File updated.');
      void load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveTenantDetail() {
    if (!tenantDetail) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await renameTenantMediaAsset(
        api,
        tenantId,
        tenantDetail.id,
        editTenantName.trim(),
      );
      setTenantDetail(updated);
      setNotice('File renamed. The file URL is unchanged.');
      void load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveTenantMove() {
    if (!tenantDetail) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await moveTenantMediaAsset(
        api,
        tenantId,
        tenantDetail.id,
        newTenantFolder.trim() ? newTenantFolder.trim() : editTenantFolder,
      );
      setTenantDetail(updated);
      setNotice('File moved. The file URL is unchanged.');
      void load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function deleteAssets(assets: MediaAsset[]) {
    setBusy(true);
    setError(null);
    let done = 0;
    for (const asset of assets) {
      try {
        await api(`/media/${asset.id}`, { method: 'DELETE' }).then((r) =>
          readJson(r),
        );
        done += 1;
      } catch (err) {
        pushToast(errorMessage(err), 'error');
      }
    }
    setBusy(false);
    setConfirmDelete(null);
    setSelectedIds(new Set());
    if (detail && assets.some((a) => a.id === detail.id)) setDetail(null);
    if (done > 0) {
      setNotice(done === 1 ? 'File deleted.' : `${done} files deleted.`);
      void load();
    }
  }

  async function deleteTenantAssets(assets: TenantMediaAsset[]) {
    setBusy(true);
    setError(null);
    let done = 0;
    for (const asset of assets) {
      try {
        await deleteTenantMediaAsset(api, tenantId, asset.id);
        done += 1;
      } catch (err) {
        pushToast(errorMessage(err), 'error');
      }
    }
    setBusy(false);
    setConfirmTenantDelete(null);
    setSelectedIds(new Set());
    if (tenantDetail && assets.some((a) => a.id === tenantDetail.id)) {
      setTenantDetail(null);
    }
    if (done > 0) {
      setNotice(done === 1 ? 'File deleted.' : `${done} files deleted.`);
      void load();
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function switchScope(next: 'platform' | 'tenant') {
    setScope(next);
    setPage(1);
    setSelectedIds(new Set());
    setDetail(null);
    setTenantDetail(null);
    setError(null);
    setNotice(null);
  }

  function pickTenant(tenant: Tenant) {
    setTenantId(tenant.id);
    setTenantChoice(tenant);
    setTenantCategory('');
    setTenantFolder('');
    setPage(1);
    setSelectedIds(new Set());
    setTenantDetail(null);
  }

  function browseTenantFolder(category: TenantMediaCategory | '', folder: string) {
    setTenantCategory(category);
    setTenantFolder(folder);
    setPage(1);
  }

  // ── Shared display rows (grid/list render both scopes) ────────────
  const rawDisplayItems: DisplayAsset[] =
    scope === 'tenant'
      ? tenantItems.map((asset) => ({
          id: asset.id,
          originalFilename: asset.filename,
          mimeType: asset.mimeType,
          kind: asset.kind,
          byteSize: asset.size,
          width: asset.width,
          height: asset.height,
          // The folder already IS the path below tenants/<id>/ (e.g.
          // 'products/gallery'); the category is shown by the chips,
          // breadcrumb and detail view, not doubled into the path.
          folder: asset.folder,
          createdAt: asset.createdAt,
          contentUrl: thumbUrls[asset.id] ?? '',
        }))
      : items.map((asset) => ({
          id: asset.id,
          originalFilename: asset.originalFilename,
          mimeType: asset.mimeType,
          kind: asset.kind,
          byteSize: asset.byteSize,
          width: asset.width,
          height: asset.height,
          folder: asset.folder,
          createdAt: asset.createdAt,
          contentUrl: resolveMediaUrl(asset.contentUrl),
        }));
  const displayItems = sortMedia(rawDisplayItems, sort);
  const displayTotal = scope === 'tenant' ? tenantTotal : total;
  const totalPages = Math.max(1, Math.ceil(displayTotal / limit));
  const selectedAssets = items.filter((item) => selectedIds.has(item.id));
  const selectedTenantAssets = tenantItems.filter((item) =>
    selectedIds.has(item.id),
  );
  const folderTree =
    scope === 'tenant' && tenantId
      ? buildFolderTree(tenantFolders?.folders ?? [], tenantId)
      : [];
  const tenantCategoryCount = (id: TenantMediaCategory): number =>
    folderTree.find((node) => node.folder === id)?.totalCount ?? 0;
  const tenantDetailUrl = tenantDetail
    ? (thumbUrls[tenantDetail.id] ?? '')
    : '';

  function openDetail(display: DisplayAsset) {
    if (scope === 'tenant') {
      setTenantDetail(
        tenantItems.find((item) => item.id === display.id) ?? null,
      );
    } else {
      setDetail(items.find((item) => item.id === display.id) ?? null);
    }
  }

  // The move select must always offer the open file's own folder —
  // the folders list refreshes a beat after a move, and without this
  // the select briefly shows the wrong folder (Root) while its value
  // points at a folder not yet in the options.
  const moveFolders = detail
    ? [...new Set([...folders, detail.folder])]
    : folders;
  const detailUrl = detail ? resolveMediaUrl(detail.contentUrl) : '';
  const currentTenantScopePath = tenantId
    ? tenantFolder
      ? `tenants/${tenantId}/${tenantFolder}`
      : tenantCategory
        ? `tenants/${tenantId}/${tenantCategory}`
        : ''
    : '';

  return (
    <>
      <PageHeader
        title="Media library"
        description={
          scope === 'tenant'
            ? 'Browse any tenant’s library — product images, branding, inbox attachments and general files — under tenants/<tenant>. Rename, move or delete as an operator; upload stays in the tenant’s own admin.'
            : 'Files for the landing page and platform branding — logos, images, documents. Pick them from any image field in the console, or manage them here.'
        }
      />
      {error ? <ErrorNote message={error} /> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}

      <div className="media-scope-tabs" role="group" aria-label="Library scope">
        <button
          type="button"
          className={`media-kind-chip${scope === 'platform' ? ' media-kind-chip--active' : ''}`}
          onClick={() => switchScope('platform')}
          aria-pressed={scope === 'platform'}
        >
          Platform
        </button>
        <button
          type="button"
          className={`media-kind-chip${scope === 'tenant' ? ' media-kind-chip--active' : ''}`}
          onClick={() => switchScope('tenant')}
          aria-pressed={scope === 'tenant'}
        >
          Tenants
        </button>
      </div>

      {scope === 'tenant' ? (
        <div className="toolbar media-tenant-picker">
          <div className="toolbar-search">
            <input
              value={tenantQuery}
              onChange={(event) => setTenantQuery(event.target.value)}
              placeholder="Search tenants by name or slug…"
              aria-label="Search tenants"
              autoComplete="off"
            />
          </div>
          <select
            value={tenantId}
            onChange={(event) => {
              const next = tenantOptions.find((t) => t.id === event.target.value);
              if (next) pickTenant(next);
            }}
            aria-label="Choose a tenant"
          >
            <option value="">Choose a tenant…</option>
            {tenantOptions.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.slug})
              </option>
            ))}
            {tenantChoice &&
            !tenantOptions.some((t) => t.id === tenantChoice.id) ? (
              <option key={tenantChoice.id} value={tenantChoice.id}>
                {tenantChoice.name} ({tenantChoice.slug})
              </option>
            ) : null}
          </select>
          {tenantChoice ? (
            <span className="media-tenant-current">
              <Building2 size={14} /> {tenantChoice.name}
            </span>
          ) : null}
        </div>
      ) : null}

      {scope === 'platform' && stats ? (
        <section className="metric-grid">
          <article className="metric metric--tint-1">
            <span className="metric-icon" aria-hidden="true">
              <Images size={16} strokeWidth={2} />
            </span>
            <span>Total files</span>
            <strong>{stats.totalFiles}</strong>
            
          </article>
          <article className="metric metric--tint-2">
            <span className="metric-icon" aria-hidden="true">
              <HardDrive size={16} strokeWidth={2} />
            </span>
            <span>Storage used</span>
            <strong>{formatBytes(stats.totalBytes)}</strong>
            
          </article>
          <article className="metric metric--tint-3">
            <span className="metric-icon" aria-hidden="true">
              <ImageIcon size={16} strokeWidth={2} />
            </span>
            <span>Images</span>
            <strong>{stats.byKind.image.files}</strong>
            <small>{formatBytes(stats.byKind.image.bytes)}</small>
          </article>
          <article className="metric metric--tint-4">
            <span className="metric-icon" aria-hidden="true">
              <FolderOpen size={16} strokeWidth={2} />
            </span>
            <span>Folders</span>
            <strong>{Math.max(stats.folderCount, folders.filter(Boolean).length)}</strong>
            
          </article>
        </section>
      ) : null}

      {scope === 'tenant' && tenantFolders ? (
        <section className="metric-grid">
          <article className="metric metric--tint-1">
            <span className="metric-icon" aria-hidden="true">
              <Images size={16} strokeWidth={2} />
            </span>
            <span>Total files</span>
            <strong>{tenantFolders.totalFiles}</strong>
            <small>{tenantChoice?.name ?? 'This tenant'}</small>
          </article>
          <article className="metric metric--tint-2">
            <span className="metric-icon" aria-hidden="true">
              <HardDrive size={16} strokeWidth={2} />
            </span>
            <span>Storage used</span>
            <strong>{formatBytes(tenantFolders.totalBytes)}</strong>
            
          </article>
          <article className="metric metric--tint-3">
            <span className="metric-icon" aria-hidden="true">
              <ImageIcon size={16} strokeWidth={2} />
            </span>
            <span>Images</span>
            <strong>{tenantFolders.byKind.image}</strong>
            <small>Videos {tenantFolders.byKind.video}</small>
          </article>
          <article className="metric metric--tint-4">
            <span className="metric-icon" aria-hidden="true">
              <FolderOpen size={16} strokeWidth={2} />
            </span>
            <span>Folders</span>
            <strong>{tenantFolders.folders.length}</strong>
            
          </article>
        </section>
      ) : null}

      <div className="toolbar">
        {showListChrome(
          scope === 'platform' ? (stats?.totalFiles ?? total) : (tenantFolders?.totalFiles ?? total),
          Boolean(search || folder || kind),
        ) ? (
        <div className="toolbar-search">
          <input
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search files by name or tag…"
            aria-label="Search media library"
            autoComplete="off"
          />
        </div>
        ) : null}
        <label className="toolbar-filter"><span>Sort</span>
          <select value={sort} onChange={(e) => setSort(e.target.value as MediaSort)} aria-label="Sort media">
            <option value="newest">Newest</option><option value="oldest">Oldest</option>
            <option value="name">Name</option><option value="size">Size</option>
          </select>
        </label>
        {scope === 'platform' && folders.length > 1 ? (
          <select
            value={folder}
            onChange={(event) => {
              setFolder(event.target.value);
              setPage(1);
            }}
            aria-label="Filter by folder"
          >
            <option value="">All folders</option>
            {folders.map((f) => (
              <option key={f} value={f}>
                {folderLabel(f)}
              </option>
            ))}
          </select>
        ) : null}
        <div className="media-view-toggle" role="group" aria-label="View">
          <button
            type="button"
            className={`button button--sm${view === 'grid' ? ' button--accent-outline' : ''}`}
            onClick={() => setView('grid')}
            aria-pressed={view === 'grid'}
          >
            <LayoutGrid size={14} /> Grid
          </button>
          <button
            type="button"
            className={`button button--sm${view === 'list' ? ' button--accent-outline' : ''}`}
            onClick={() => setView('list')}
            aria-pressed={view === 'list'}
          >
            <ListIcon size={14} /> List
          </button>
        </div>
        {canManage && scope === 'platform' ? (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept={mediaAcceptForKinds()}
              multiple
              className="media-file-input"
              onChange={(event) => {
                void handleFiles(event.target.files);
                event.target.value = '';
              }}
            />
            <button
              type="button"
              className="button button--primary"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={14} /> {uploading ? 'Uploading…' : 'Upload'}
            </button>
          </>
        ) : null}
      </div>

      {scope === 'tenant' && tenantId ? (
        <div className="media-kind-chips" role="group" aria-label="Filter by category">
          <button
            type="button"
            className={`media-kind-chip${tenantCategory === '' ? ' media-kind-chip--active' : ''}`}
            onClick={() => browseTenantFolder('', '')}
          >
            All categories
          </button>
          {TENANT_MEDIA_CATEGORIES.filter(
            (c) => tenantCategory === c || tenantCategoryCount(c) > 0,
          ).map((c) => (
            <button
              key={c}
              type="button"
              className={`media-kind-chip${tenantCategory === c ? ' media-kind-chip--active' : ''}`}
              onClick={() => browseTenantFolder(c, '')}
            >
              {TENANT_MEDIA_CATEGORY_LABELS[c]} ({tenantCategoryCount(c)})
            </button>
          ))}
        </div>
      ) : null}

      <div className="media-kind-chips" role="group" aria-label="Filter by type">
        <button
          type="button"
          className={`media-kind-chip${kind === '' ? ' media-kind-chip--active' : ''}`}
          onClick={() => {
            setKind('');
            setPage(1);
          }}
        >
          All
        </button>
        {(scope === 'tenant' ? TENANT_KINDS : MEDIA_KINDS)
          .filter((k) => {
            if (kind === k) return true;
            const count =
              scope === 'platform'
                ? stats?.byKind[k].files
                : tenantFolders && k in tenantFolders.byKind
                  ? tenantFolders.byKind[k as 'image' | 'video' | 'audio' | 'other']
                  : undefined;
            return count === undefined || count > 0;
          })
          .map((k) => (
          <button
            key={k}
            type="button"
            className={`media-kind-chip${kind === k ? ' media-kind-chip--active' : ''}`}
            onClick={() => {
              setKind(k);
              setPage(1);
            }}
          >
            {MEDIA_KIND_LABELS[k]}
            {scope === 'platform' && stats ? ` (${stats.byKind[k].files})` : ''}
            {scope === 'tenant' && tenantFolders && k in tenantFolders.byKind
              ? ` (${tenantFolders.byKind[k as 'image' | 'video' | 'audio' | 'other']})`
              : ''}
          </button>
        ))}
      </div>

      {selectedIds.size > 0 ? (
        <div className="media-bulk-bar" role="status">
          <span>{selectedIds.size} selected</span>
          <button
            type="button"
            className="button button--sm"
            onClick={() => setSelectedIds(new Set())}
          >
            Clear
          </button>
          {canManage ? (
            <button
              type="button"
              className="button button--sm button--danger-solid"
              onClick={() =>
                scope === 'tenant'
                  ? setConfirmTenantDelete(selectedTenantAssets)
                  : setConfirmDelete(selectedAssets)
              }
            >
              <Trash2 size={14} /> Delete selected
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className={
          scope === 'tenant' && tenantId ? 'media-layout' : undefined
        }
      >
        {scope === 'tenant' && tenantId ? (
          <aside className="media-tree" aria-label="Folder tree">
            <p className="media-tree-title">
              <FolderTree size={14} /> Folders
            </p>
            <button
              type="button"
              className={`media-tree-node${tenantCategory === '' ? ' media-tree-node--active' : ''}`}
              onClick={() => browseTenantFolder('', '')}
            >
              All files
            </button>
            {folderTree.map((node) => (
              <MediaTreeNode
                key={node.path}
                node={node}
                depth={0}
                activePath={currentTenantScopePath}
                onSelect={(category, folder) =>
                  browseTenantFolder(category, folder)
                }
              />
            ))}
            <p className="media-tree-note">
              Folders are derived from the tenant’s file paths — custom
              folders appear here as they exist on disk.
            </p>
          </aside>
        ) : null}

        <div className="media-main">
          {scope === 'tenant' && tenantId ? (
            <nav className="media-breadcrumb" aria-label="Breadcrumb">
              <button type="button" onClick={() => browseTenantFolder('', '')}>
                {tenantChoice?.name ?? 'Tenant'}
              </button>
              {tenantCategory ? (
                <>
                  <ChevronRight size={12} aria-hidden="true" />
                  <button
                    type="button"
                    onClick={() => browseTenantFolder(tenantCategory, '')}
                  >
                    {TENANT_MEDIA_CATEGORY_LABELS[tenantCategory]}
                  </button>
                </>
              ) : null}
              {tenantFolder
                ? tenantFolder.split('/').map((segment, index, parts) => (
                    <span key={segment}>
                      <ChevronRight size={12} aria-hidden="true" />
                      <button
                        type="button"
                        onClick={() =>
                          browseTenantFolder(
                            tenantCategory,
                            parts.slice(0, index + 1).join('/'),
                          )
                        }
                      >
                        {segment}
                      </button>
                    </span>
                  ))
                : null}
            </nav>
          ) : null}

          <div
            className={`card media-dropzone${dragOver ? ' media-dropzone--dragover' : ''}`}
            onDragOver={(event) => {
              if (!canManage || scope !== 'platform') return;
              event.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(event) => {
              if (!canManage || scope !== 'platform') return;
              event.preventDefault();
              setDragOver(false);
              void handleFiles(event.dataTransfer.files);
            }}
          >
            {loading ? (
              <Skeleton rows={4} />
            ) : scope === 'tenant' && !tenantId ? (
              <EmptyState icon={Building2} title="Choose a tenant"></EmptyState>
            ) : displayItems.length === 0 ? (
              <EmptyState
                icon={Images}
                title={
                  search || kind || folder || tenantCategory || tenantFolder
                    ? 'No files match'
                    : 'The library is empty'
                }
              >
                {search || kind || folder || tenantCategory || tenantFolder
                  ? 'Try a different search or filter.'
                  : scope === 'tenant'
                    ? 'This tenant has no media files yet.'
                    : 'Upload your first file to use it anywhere in the console.'}
              </EmptyState>
            ) : view === 'grid' ? (
              <div className="media-grid">
                {displayItems.map((asset) => {
                  const Icon = mediaKindIcon(asset.kind);
                  return (
                    <article key={asset.id} className="media-card media-card--page">
                      {canManage ? (
                        <input
                          type="checkbox"
                          className="media-card-select"
                          checked={selectedIds.has(asset.id)}
                          onChange={() => toggleSelect(asset.id)}
                          aria-label={`Select ${asset.originalFilename}`}
                        />
                      ) : null}
                      <button
                        type="button"
                        className="media-card-body"
                        onClick={() => openDetail(asset)}
                        title={`${asset.originalFilename} · ${formatBytes(asset.byteSize)}`}
                      >
                        <span className="media-thumb">
                          {asset.kind === 'image' && asset.contentUrl ? (
                            <img
                              src={asset.contentUrl}
                              alt=""
                              loading="lazy"
                            />
                          ) : asset.kind === 'video' && asset.contentUrl ? (
                            <video
                              src={asset.contentUrl}
                              preload="metadata"
                              muted
                            />
                          ) : (
                            <Icon size={28} strokeWidth={1.5} />
                          )}
                        </span>
                        <span className="media-card-name">
                          {asset.originalFilename}
                        </span>
                        <span className="media-card-meta">
                          {formatBytes(asset.byteSize)}
                          {asset.width && asset.height
                            ? ` · ${asset.width}×${asset.height}`
                            : ''}
                          {asset.folder ? ` · ${asset.folder}` : ''}
                        </span>
                      </button>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="media-table">
                  <thead>
                    <tr>
                      {canManage ? <th aria-label="Select" /> : null}
                      <th aria-label="Preview" />
                      <th>Name</th>
                      <th>Type</th>
                      <th>Size</th>
                      <th>Folder</th>
                      <th>Uploaded</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {displayItems.map((asset) => {
                      const Icon = mediaKindIcon(asset.kind);
                      return (
                        <tr key={asset.id}>
                          {canManage ? (
                            <td>
                              <input
                                type="checkbox"
                                checked={selectedIds.has(asset.id)}
                                onChange={() => toggleSelect(asset.id)}
                                aria-label={`Select ${asset.originalFilename}`}
                              />
                            </td>
                          ) : null}
                          <td>
                            <span className="media-thumb media-thumb--sm">
                              {asset.kind === 'image' && asset.contentUrl ? (
                                <img
                                  src={asset.contentUrl}
                                  alt=""
                                  loading="lazy"
                                />
                              ) : (
                                <Icon size={20} strokeWidth={1.5} />
                              )}
                            </span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="table-link"
                              onClick={() => openDetail(asset)}
                            >
                              {asset.originalFilename}
                            </button>
                          </td>
                          <td>{MEDIA_KIND_LABELS[asset.kind]}</td>
                          <td>{formatBytes(asset.byteSize)}</td>
                          <td>{folderLabel(asset.folder)}</td>
                          <td>{formatDateTime(asset.createdAt)}</td>
                          <td>
                            <button
                              type="button"
                              className="button button--sm"
                              onClick={() => {
                                if (scope === 'tenant') {
                                  const original = tenantItems.find(
                                    (item) => item.id === asset.id,
                                  );
                                  if (original) void copyTenantUrl(original);
                                } else {
                                  const original = items.find(
                                    (item) => item.id === asset.id,
                                  );
                                  if (original) void copyUrl(original);
                                }
                              }}
                            >
                              <Copy size={14} /> Copy URL
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {dragOver && scope === 'platform' ? (
              <p className="media-dropzone-hint">Drop files to upload them</p>
            ) : null}
          </div>
        </div>
      </div>

      <Pager
        page={page}
        totalPages={totalPages}
        total={displayTotal}
        limit={limit}
        onPage={setPage}
        onLimit={(next) => {
          setLimit(next);
          setPage(1);
        }}
      />

      {/* Detail modal: preview + metadata + usage + edit actions. */}
      <Modal
        open={detail !== null}
        title={detail?.originalFilename ?? 'File'}
        onClose={() => setDetail(null)}
        wide
      >
        {detail ? (
          <div className="media-detail">
            <div className="media-detail-preview">
              {detail.kind === 'image' ? (
                <img src={detailUrl} alt={detail.originalFilename} />
              ) : detail.kind === 'video' ? (
                <video src={detailUrl} controls preload="metadata" />
              ) : detail.kind === 'audio' ? (
                <audio src={detailUrl} controls preload="metadata" />
              ) : (
                <span className="media-detail-icon">
                  {(() => {
                    const Icon = mediaKindIcon(detail.kind);
                    return <Icon size={48} strokeWidth={1} />;
                  })()}
                </span>
              )}
            </div>
            <dl className="media-detail-meta">
              <div>
                <dt>Type</dt>
                <dd>
                  {MEDIA_KIND_LABELS[detail.kind]} · {detail.mimeType}
                </dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd>
                  {formatBytes(detail.byteSize)}
                  {detail.width && detail.height
                    ? ` · ${detail.width}×${detail.height}px`
                    : ''}
                </dd>
              </div>
              <div>
                <dt>Folder</dt>
                <dd>{folderLabel(detail.folder)}</dd>
              </div>
              <div>
                <dt>Tags</dt>
                <dd>{detail.tags.length > 0 ? detail.tags.join(', ') : '—'}</dd>
              </div>
              <div>
                <dt>Storage</dt>
                <dd>{detail.driver === 'local' ? 'Local volume' : 'R2'}</dd>
              </div>
              <div>
                <dt>Uploaded</dt>
                <dd>{formatDateTime(detail.createdAt)}</dd>
              </div>
              <div>
                <dt>Checksum</dt>
                <dd className="media-mono">{detail.checksumSha256.slice(0, 16)}…</dd>
              </div>
              <div>
                <dt>URL</dt>
                <dd className="media-detail-url">
                  <span className="media-mono">{detailUrl}</span>
                  <button
                    type="button"
                    className="button button--sm"
                    onClick={() => void copyUrl(detail)}
                  >
                    <Copy size={14} /> Copy
                  </button>
                </dd>
              </div>
              <div>
                <dt>Used in</dt>
                <dd>
                  {usageError
                    ? `Could not check usage (${usageError}) — this file may still be used somewhere.`
                    : usage === null
                      ? 'Checking…'
                      : usage.length === 0
                        ? 'Not used anywhere yet.'
                        : usage.map((ref) => ref.label).join(' · ')}
                </dd>
              </div>
            </dl>

            {canManage ? (
              <>
                <div className="media-detail-edit">
                  <label className="inline-field">
                    <span>Rename</span>
                    <input
                      value={editName}
                      onChange={(event) => setEditName(event.target.value)}
                      aria-label="File name"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button--accent button--sm"
                    disabled={busy || editName.trim() === detail.originalFilename}
                    onClick={() => void saveDetail({ rename: editName.trim() })}
                  >
                    Save name
                  </button>
                </div>
                <div className="media-detail-edit">
                  <label className="inline-field">
                    <span>Move to folder</span>
                    <select
                      value={editFolder}
                      onChange={(event) => {
                        setEditFolder(event.target.value);
                        setNewFolder('');
                      }}
                      aria-label="Folder"
                    >
                      {moveFolders.map((f) => (
                        <option key={f} value={f}>
                          {folderLabel(f)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="inline-field">
                    <span>Or a new folder</span>
                    <input
                      value={newFolder}
                      onChange={(event) => setNewFolder(event.target.value)}
                      placeholder="landing/hero"
                      aria-label="New folder"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button--accent button--sm"
                    disabled={busy}
                    onClick={() =>
                      void saveDetail({
                        move: newFolder.trim() ? newFolder.trim() : editFolder,
                      })
                    }
                  >
                    Move
                  </button>
                </div>
                <div className="media-detail-edit">
                  <label className="inline-field">
                    <span>Tags (comma-separated)</span>
                    <input
                      value={editTags}
                      onChange={(event) => setEditTags(event.target.value)}
                      placeholder="hero, landing"
                      aria-label="Tags"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button--accent button--sm"
                    disabled={busy}
                    onClick={() =>
                      void saveDetail({
                        tags: editTags
                          .split(',')
                          .map((t) => t.trim())
                          .filter(Boolean),
                      })
                    }
                  >
                    Save tags
                  </button>
                </div>
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="button button--danger-solid"
                    disabled={busy}
                    onClick={() => setConfirmDelete([detail])}
                  >
                    <Trash2 size={14} /> Delete file
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </Modal>

      {/* Tenant detail modal: preview + metadata + rename / move /
          delete. Move is logical (folder only, URL unchanged); rename
          is physical (URL changes, refused while attached). */}
      <Modal
        open={tenantDetail !== null}
        title={tenantDetail?.filename ?? 'File'}
        onClose={() => setTenantDetail(null)}
        wide
      >
        {tenantDetail ? (
          <div className="media-detail">
            <div className="media-detail-preview">
              {tenantDetail.kind === 'image' && tenantDetailUrl ? (
                <img src={tenantDetailUrl} alt={tenantDetail.filename} />
              ) : tenantDetail.kind === 'video' && tenantDetailUrl ? (
                <video src={tenantDetailUrl} controls preload="metadata" />
              ) : (
                <span className="media-detail-icon">
                  {(() => {
                    const Icon = mediaKindIcon(tenantDetail.kind);
                    return <Icon size={48} strokeWidth={1} />;
                  })()}
                </span>
              )}
            </div>
            <dl className="media-detail-meta">
              <div>
                <dt>Tenant</dt>
                <dd>{tenantChoice?.name ?? tenantId}</dd>
              </div>
              <div>
                <dt>Category</dt>
                <dd>{TENANT_MEDIA_CATEGORY_LABELS[tenantDetail.category]}</dd>
              </div>
              <div>
                <dt>Folder</dt>
                <dd>{tenantScopeLabel(tenantDetail.scopePath, tenantId)}</dd>
              </div>
              <div>
                <dt>Type</dt>
                <dd>
                  {MEDIA_KIND_LABELS[tenantDetail.kind]} · {tenantDetail.mimeType}
                </dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd>
                  {formatBytes(tenantDetail.size)}
                  {tenantDetail.width && tenantDetail.height
                    ? ` · ${tenantDetail.width}×${tenantDetail.height}px`
                    : ''}
                </dd>
              </div>
              <div>
                <dt>Attached to</dt>
                <dd>
                  {tenantDetail.attachments.length === 0
                    ? 'Not attached anywhere.'
                    : tenantDetail.attachments
                        .map((a) => `${a.entityType} ${a.entityId.slice(0, 8)}…`)
                        .join(' · ')}
                </dd>
              </div>
              <div>
                <dt>Uploaded</dt>
                <dd>{formatDateTime(tenantDetail.createdAt)}</dd>
              </div>
              <div>
                <dt>URL</dt>
                <dd className="media-detail-url">
                  <span className="media-mono">{tenantDetail.url}</span>
                  <button
                    type="button"
                    className="button button--sm"
                    onClick={() => void copyTenantUrl(tenantDetail)}
                  >
                    <Copy size={14} /> Copy
                  </button>
                </dd>
              </div>
            </dl>

            {canManage ? (
              <>
                <div className="media-detail-edit">
                  <label className="inline-field">
                    <span>Rename</span>
                    <input
                      value={editTenantName}
                      onChange={(event) => setEditTenantName(event.target.value)}
                      aria-label="File name"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button--accent button--sm"
                    disabled={
                      busy || editTenantName.trim() === tenantDetail.filename
                    }
                    onClick={() => void saveTenantDetail()}
                  >
                    Save name
                  </button>
                </div>
                <div className="media-detail-edit">
                  <label className="inline-field">
                    <span>Move to folder</span>
                    <select
                      value={editTenantFolder}
                      onChange={(event) => {
                        setEditTenantFolder(event.target.value);
                        setNewTenantFolder('');
                      }}
                      aria-label="Folder"
                    >
                      <option value="">Library root</option>
                      {(tenantFolders?.folders ?? []).map((f) => (
                        <option key={f.path} value={f.path}>
                          {tenantScopeLabel(
                            `tenants/${tenantId}/${f.path}`,
                            tenantId,
                          )}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="inline-field">
                    <span>Or a new folder</span>
                    <input
                      value={newTenantFolder}
                      onChange={(event) => setNewTenantFolder(event.target.value)}
                      placeholder="products/summer-sale"
                      aria-label="New folder"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button--accent button--sm"
                    disabled={busy}
                    onClick={() => void saveTenantMove()}
                  >
                    Move
                  </button>
                </div>
                <p className="media-detail-note">
                  Rename changes the file name and its URL (the extension
                  stays the same) and is refused while the file is
                  attached — detach it in the tenant’s admin first. Move
                  only changes the folder; the URL stays the same.
                  Upload lives in the tenant’s own admin.
                </p>
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="button button--danger-solid"
                    disabled={busy}
                    onClick={() => setConfirmTenantDelete([tenantDetail])}
                  >
                    <Trash2 size={14} /> Delete file
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={confirmDelete !== null}
        title={
          confirmDelete && confirmDelete.length > 1
            ? `Delete ${confirmDelete.length} files?`
            : 'Delete this file?'
        }
        body={
          confirmDelete && confirmDelete.length === 1
            ? `“${confirmDelete[0]!.originalFilename}” will be removed from the library and its stored file deleted.`
            : `${confirmDelete?.length ?? 0} files will be removed from the library and their stored files deleted.`
        }
        dangerNote={
          detail &&
          confirmDelete?.length === 1 &&
          confirmDelete[0]!.id === detail.id &&
          usage &&
          usage.length > 0
            ? `This file is used in: ${usage.map((u) => u.label).join(', ')}. Deleting it breaks those references.`
            : detail &&
                confirmDelete?.length === 1 &&
                confirmDelete[0]!.id === detail.id &&
                usageError
              ? 'Usage could not be checked, so this file may still be used somewhere. Deleting it could break those references.'
              : undefined
        }
        confirmLabel="Delete"
        danger
        busy={busy}
        onConfirm={() => {
          if (confirmDelete) void deleteAssets(confirmDelete);
        }}
        onClose={() => setConfirmDelete(null)}
      />

      <ConfirmDialog
        open={confirmTenantDelete !== null}
        title={
          confirmTenantDelete && confirmTenantDelete.length > 1
            ? `Delete ${confirmTenantDelete.length} files from ${tenantChoice?.name ?? 'this tenant'}?`
            : 'Delete this file?'
        }
        body={
          confirmTenantDelete && confirmTenantDelete.length === 1
            ? `“${confirmTenantDelete[0]!.filename}” will be removed from ${tenantChoice?.name ?? 'this tenant'}’s library and its stored file deleted.`
            : `${confirmTenantDelete?.length ?? 0} files will be removed from ${tenantChoice?.name ?? 'this tenant'}’s library and their stored files deleted.`
        }
        dangerNote={
          confirmTenantDelete?.length === 1 &&
          (confirmTenantDelete[0]!.attachedCount ?? 0) > 0
            ? `This file is attached to ${confirmTenantDelete[0]!.attachedCount} item(s). Delete is blocked while attached — detach it in the tenant’s admin first.`
            : undefined
        }
        confirmLabel="Delete"
        danger
        busy={busy}
        onConfirm={() => {
          if (confirmTenantDelete) void deleteTenantAssets(confirmTenantDelete);
        }}
        onClose={() => setConfirmTenantDelete(null)}
      />
    </>
  );
}

function MediaTreeNode({
  node,
  depth,
  activePath,
  onSelect,
}: {
  node: FolderTreeNode;
  depth: number;
  activePath: string;
  onSelect: (category: TenantMediaCategory | '', folder: string) => void;
}) {
  const active =
    activePath === node.path ||
    (activePath.startsWith(`${node.path}/`) && node.children.length > 0);
  return (
    <>
      <button
        type="button"
        className={`media-tree-node${active ? ' media-tree-node--active' : ''}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onSelect(node.category, node.folder)}
        aria-current={active ? true : undefined}
      >
        {node.name}
        {node.totalCount > 0 ? (
          <span className="media-tree-count"> {node.totalCount}</span>
        ) : null}
      </button>
      {node.children.map((child) => (
        <MediaTreeNode
          key={child.path}
          node={child}
          depth={depth + 1}
          activePath={activePath}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}
