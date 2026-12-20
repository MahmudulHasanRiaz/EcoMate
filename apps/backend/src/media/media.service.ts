import {
  tenantCompound,
  requireTenantId,
  getTenantContext,
} from '../tenancy/tenant-context';
import {
  normalizeFolder,
  categoryOfMedia,
  BUILTIN_CATEGORY_IDS,
  type MediaCategoryId,
} from './media-folders';
import { buildFileUrl, storageKeyFromUrl } from '../storage/storage-keys';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService, type UploadFile } from '../storage/storage.service';
import { extname } from 'path';
import { readFile, unlink } from 'fs/promises';
import { fingerprintIngest } from './media-compute-rs.adapter';
import { MediaQueueService } from './media-queue/media-queue.service';
import { SecureFetcher, defaultHttpTransport } from '../images/secure-fetcher';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { MediaDrizzleRepository } from './media-drizzle.repository';
import { MediaIngestSyncDrizzleRepository } from './media-ingest-sync-drizzle.repository';
import { defaultDns } from '../images/ip-classifier';

const REMOTE_INGEST_MAX_BYTES = 25 * 1024 * 1024;
const REMOTE_INGEST_TIMEOUT_MS = 20_000;
/** Some CDNs refuse non-browser user agents; media ingest uses a browser UA. */
const REMOTE_INGEST_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const REMOTE_INGEST_ACCEPT =
  'image/avif,image/webp,image/apng,image/svg+xml,image/*,video/*;q=0.8,*/*;q=0.5';

function isLocalUrl(url: string): boolean {
  return /^\/(uploads|api)\//.test(url) || url.startsWith('/uploads/');
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly secureFetcher: SecureFetcher;
  private readonly drizzleReads?: MediaDrizzleRepository;
  private readonly drizzleIngestSync?: MediaIngestSyncDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). MediaModule imports both; construction never
   * connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly mediaQueue: MediaQueueService,
    @Optional()
    @Inject(SecureFetcher)
    secureFetcher?: SecureFetcher,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new MediaDrizzleRepository(database)
      : undefined;
    this.drizzleIngestSync = database
      ? new MediaIngestSyncDrizzleRepository(database)
      : undefined;
    // Default: the shared DNS-pinned fetcher. Tests inject a mock; the
    // module does not register SecureFetcher as a provider, so @Optional
    // resolves to undefined in production and this default applies.
    this.secureFetcher =
      secureFetcher ?? new SecureFetcher(defaultDns, defaultHttpTransport);
  }

  /**
   * Dual-path read selection (packet8 batch B, hr-leave pattern):
   * the closure-flag system is the only enable path — 'media.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_MEDIA_READS (+ optional
   * tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED master
   * switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Scope is the pure reads ONLY: findAll/findOne
   * (listForOperator/detailForOperator delegate to them),
   * getAttachments, listFolders, foldersForOperator stats, and
   * (via MediaResolverService) derivative resolution. Uploads,
   * writes, storage, folder writes and every read inside a
   * write/queue closure stay on Prisma.
   * See media-drizzle.repository.ts header.
   *
   * findAll/findOne already requireTenantId() on the Prisma path,
   * so the validated tenantId is in hand for the cohort check.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'media.reads' registry entry + env companions land in the
   * packet8 integration packet (not touched here); defaults off
   * (fail-to-Prisma) until then.
   */
  private drizzleRead(tenantId: string): MediaDrizzleRepository | null {
    if (!this.flags?.isClosureEnabled('media.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "media.reads" is enabled but DatabaseService ' +
          'is not wired into MediaModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return this.drizzleReads;
  }

  /**
   * Dual-path write selection (packet17-F, designations pattern):
   * 'media.writes' via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_MEDIA_WRITES
   * (+ cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry + env
   * companions land in the packet17 integration packet
   * (coordinator-owned; ClosureKey cast goes away then).
   * METADATA CRUD ONLY — storage/queue closures (remove/
   * bulkRemove/renameMedia/ingest/sync/backfill/reprocess) stay
   * pinned to Prisma. Callers already requireTenantId() first.
   */
  private drizzleWrite(tenantId: string): MediaDrizzleRepository | null {
    if (!this.flags?.isClosureEnabled('media.writes' as ClosureKey, tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "media.writes" is enabled but DatabaseService ' +
          'is not wired into MediaModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return this.drizzleReads;
  }

  /** Packet29-E 'media.ingest-sync' selector (flag OFF default). */
  private drizzleIngest(
    tenantId: string,
  ): MediaIngestSyncDrizzleRepository | null {
    if (
      !this.flags?.isClosureEnabled('media.ingest-sync' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleIngestSync) {
      throw new Error(
        'Closure "media.ingest-sync" is enabled but DatabaseService ' +
          'is not wired into MediaModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return this.drizzleIngestSync;
  }

  /**
   * Tenant-scoped list. Tenancy is enforced twice: PostgreSQL RLS (the
   * `tenant_isolation` policy on Media, final boundary) AND an explicit
   * `tenantId` predicate here, so a query is never one missing RLS
   * setting — or one owner-role connection — away from leaking another
   * tenant's files. Every other method below scopes the same way.
   *
   * `folder` browses one folder (exact match); combined with `search`
   * it searches that folder's subtree. `category` filters by built-in
   * root (`products` / `branding` / `inbox` incl. subfolders);
   * `general` is everything outside the built-in roots (root files +
   * custom top-level folders).
   */
  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    type?: string;
    attached?: string;
    folder?: string;
    category?: string;
  }) {
    const tenantId = requireTenantId();
    // Clamp like listForOperator: a negative page made Prisma throw
    // (500) and an unbounded perPage could pull the whole library in
    // one response.
    const page = Math.max(1, Math.floor(query.page ?? 1) || 1);
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 24) || 24),
    );
    const drizzle = this.drizzleRead(tenantId);
    if (drizzle) {
      const result = await drizzle.findAll(tenantId, page, perPage, query);
      return {
        data: result.data.map((row) => ({
          ...row,
          category: categoryOfMedia(row.folder, row.attachments),
        })),
        meta: result.meta,
      };
    }
    // Packet47-G shadow dual-read (media.reads), OFF default;
    // media writes/ingest/remove are never shadowed. Category
    // validation stays ahead of the shadow call (error semantics).
    if (
      query.category !== undefined &&
      query.category !== '' &&
      query.category !== 'products' &&
      query.category !== 'branding' &&
      query.category !== 'inbox' &&
      query.category !== 'general'
    ) {
      throw new BadRequestException(
        'category must be products, branding, inbox or general',
      );
    }
    const prismaRead = async () => {
      const where: any = { tenantId };
      if (query.search)
        where.filename = { contains: query.search, mode: 'insensitive' };
      if (query.type === 'image') where.mimeType = { startsWith: 'image/' };
      if (query.type === 'video') where.mimeType = { startsWith: 'video/' };
      if (query.type === 'audio') where.mimeType = { startsWith: 'audio/' };
      if (query.type === 'other') {
        where.NOT = [
          { mimeType: { startsWith: 'image/' } },
          { mimeType: { startsWith: 'video/' } },
          { mimeType: { startsWith: 'audio/' } },
        ];
      }
      if (query.attached === 'yes') where.attachments = { some: {} };
      if (query.attached === 'no') where.attachments = { none: {} };
      if (query.folder !== undefined) {
        const folder = normalizeFolder(query.folder);
        if (query.search && folder !== '') {
          // Search scopes to the folder subtree (the folder itself plus
          // everything under it); browsing without a search shows the
          // folder's direct contents only.
          where.AND = [
            {
              OR: [{ folder }, { folder: { startsWith: `${folder}/` } }],
            },
          ];
        } else if (!query.search) {
          where.folder = folder;
        }
        // Root + search needs no folder constraint (root subtree is all).
      }
      if (query.category !== undefined && query.category !== '') {
        const category = query.category as MediaCategoryId;
        if (
          category !== 'products' &&
          category !== 'branding' &&
          category !== 'inbox' &&
          category !== 'general'
        ) {
          throw new BadRequestException(
            'category must be products, branding, inbox or general',
          );
        }
        if (category === 'general') {
          const builtin = [...BUILTIN_CATEGORY_IDS];
          where.AND = [
            ...(where.AND ?? []),
            {
              NOT: {
                OR: [
                  ...builtin.map((c) => ({ folder: c })),
                  ...builtin.map((c) => ({
                    folder: { startsWith: `${c}/` },
                  })),
                ],
              },
            },
          ];
        } else {
          where.OR = [
            { folder: category },
            { folder: { startsWith: `${category}/` } },
          ];
        }
      }

      const [rows, total] = await Promise.all([
        this.prisma.media.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: { createdAt: 'desc' },
          include: {
            attachments: { select: { entityType: true, entityId: true } },
            _count: { select: { attachments: true } },
          },
        }),
        this.prisma.media.count({ where }),
      ]);
      const data = rows.map((row: any) => ({
        ...row,
        category: categoryOfMedia(row.folder, row.attachments),
      }));
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleReads;
    return (
      shadowReadOrNull(
        this.shadow,
        'media.reads',
        tenantId,
        prismaRead,
        repo
          ? async () => {
              const result = await repo.findAll(tenantId, page, perPage, query);
              return {
                data: result.data.map((row) => ({
                  ...row,
                  category: categoryOfMedia(row.folder, row.attachments),
                })),
                meta: result.meta,
              };
            }
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const tenantId = requireTenantId();
    const drizzle = this.drizzleRead(tenantId);
    const prismaRead = () =>
      this.prisma.media.findFirst({
        where: { id, tenantId },
        include: {
          attachments: true,
          _count: { select: { attachments: true } },
        },
      });
    const repo = this.drizzleReads;
    const media = drizzle
      ? await drizzle.findOne(tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'media.reads',
          tenantId,
          prismaRead,
          repo ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!media) throw new NotFoundException('Media not found');
    return {
      ...media,
      category: categoryOfMedia(
        (media as any).folder,
        (media as any).attachments,
      ),
    };
  }

  async updateMeta(id: string, dto: { alt?: string }) {
    const tenantId = requireTenantId();
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) return drizzle.updateMeta(tenantId, id, dto.alt);
    const media = await this.prisma.media.findFirst({
      where: { id, tenantId },
    });
    if (!media) throw new NotFoundException('Media not found');
    return this.prisma.media.update({
      where: { id },
      data: { alt: dto.alt ?? media.alt },
    });
  }

  async getAttachments(id: string) {
    const tenantId = requireTenantId();
    const drizzle = this.drizzleRead(tenantId);
    if (drizzle) {
      const bundle = await drizzle.getAttachments(tenantId, id);
      if (!bundle) throw new NotFoundException('Media not found');
      return this.attachmentDetails(bundle);
    }
    const media = await this.prisma.media.findFirst({
      where: { id, tenantId },
      include: { attachments: true },
    });
    if (!media) throw new NotFoundException('Media not found');

    const productIds = media.attachments
      .filter((a) => a.entityType === 'product')
      .map((a) => a.entityId);
    const comboIds = media.attachments
      .filter((a) => a.entityType === 'combo')
      .map((a) => a.entityId);
    const categoryIds = media.attachments
      .filter((a) => a.entityType === 'category')
      .map((a) => a.entityId);
    const variantIds = media.attachments
      .filter((a) => a.entityType === 'variant')
      .map((a) => a.entityId);

    type ProductInfo = { id: string; name: string; slug: string };
    type ComboInfo = { id: string; name: string };
    type CategoryInfo = { id: string; name: string };
    type VariantInfo = {
      id: string;
      sku: string;
      product: { name: string } | null;
    };

    const [products, combos, categories, variants] = await Promise.all([
      productIds.length
        ? this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, name: true, slug: true },
          })
        : (Promise.resolve([]) as Promise<ProductInfo[]>),
      comboIds.length
        ? this.prisma.combo.findMany({
            where: { id: { in: comboIds } },
            select: { id: true, name: true },
          })
        : (Promise.resolve([]) as Promise<ComboInfo[]>),
      categoryIds.length
        ? this.prisma.category.findMany({
            where: { id: { in: categoryIds } },
            select: { id: true, name: true },
          })
        : (Promise.resolve([]) as Promise<CategoryInfo[]>),
      variantIds.length
        ? this.prisma.productVariant.findMany({
            where: { id: { in: variantIds } },
            select: {
              id: true,
              sku: true,
              product: { select: { name: true } },
            },
          })
        : (Promise.resolve([]) as Promise<VariantInfo[]>),
    ]);

    return this.attachmentDetails({
      attachments: media.attachments,
      products,
      combos,
      categories,
      variants,
    });
  }

  /** Shared getAttachments shaping for both read paths. */
  private attachmentDetails(bundle: {
    attachments: { entityType: string; entityId: string }[];
    products: { id: string; name: string; slug: string }[];
    combos: { id: string; name: string }[];
    categories: { id: string; name: string }[];
    variants: {
      id: string;
      sku: string;
      product: { name: string } | null;
    }[];
  }): { entityType: string; entityId: string; entityName: string }[] {
    const { attachments, products, combos, categories, variants } = bundle;
    const productMap = new Map(products.map((p) => [p.id, p]));
    const comboMap = new Map(combos.map((c) => [c.id, c]));
    const categoryMap = new Map(categories.map((c) => [c.id, c]));
    const variantMap = new Map(variants.map((v) => [v.id, v]));

    const details: {
      entityType: string;
      entityId: string;
      entityName: string;
    }[] = [];
    for (const att of attachments) {
      let entityName = att.entityId;
      if (att.entityType === 'product') {
        const p = productMap.get(att.entityId);
        if (p) entityName = p.name;
      } else if (att.entityType === 'combo') {
        const c = comboMap.get(att.entityId);
        if (c) entityName = c.name;
      } else if (att.entityType === 'category') {
        const c = categoryMap.get(att.entityId);
        if (c) entityName = c.name;
      } else if (att.entityType === 'variant') {
        const v = variantMap.get(att.entityId);
        if (v) entityName = `${v.product?.name || ''} (${v.sku})`;
      } else if (att.entityType === 'storefront') {
        entityName = `Storefront · ${att.entityId}`;
      }
      details.push({
        entityType: att.entityType,
        entityId: att.entityId,
        entityName,
      });
    }
    return details;
  }

  async remove(id: string, force = false) {
    const tenantId = requireTenantId();
    const media = await this.prisma.media.findFirst({
      where: { id, tenantId },
      include: { _count: { select: { attachments: true } } },
    });
    if (!media) throw new NotFoundException('Media not found');

    if (!force && media._count.attachments > 0) {
      throw new ConflictException(
        `Media is attached to ${media._count.attachments} item(s). Detach first or pass ?force=true.`,
      );
    }

    await this.mediaQueue.deleteDerivatives(id);

    // The stored key is the `filename` column (e.g. `t/<tenantId>/…`).
    // Never derive it from the URL basename: a tenant-prefixed key's
    // basename is not its key, and deleting by basename could remove a
    // different (legacy flat) file of the same name. A key naming
    // another tenant is refused outright.
    const key = (media as any).filename as string;
    const keyTenant = /^t\/([0-9a-f-]{36})\//i.exec(key)?.[1];
    if (keyTenant && keyTenant.toLowerCase() !== tenantId.toLowerCase()) {
      throw new BadRequestException(
        'Media storage key belongs to another tenant',
      );
    }
    try {
      await this.storage.delete(key);
    } catch (err) {
      this.logger.warn(
        `Storage delete failed for ${key}: ${(err as Error).message}`,
      );
    }
    try {
      await this.prisma.media.delete({ where: { id } });
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === 'P2025') throw new NotFoundException('Media not found');
      throw err;
    }

    return { message: 'Media deleted' };
  }

  async bulkRemove(ids: string[], force = false) {
    // The controller body is unvalidated plain JSON: a missing/non-array
    // `ids` previously threw a TypeError (500), and an unbounded array
    // ran unbounded sequential deletes. The admin UI selects at most
    // one page (48); 500 leaves generous API headroom.
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      throw new BadRequestException('ids must be an array of media ids');
    }
    if (ids.length > 500) {
      throw new BadRequestException('ids must contain at most 500 media ids');
    }
    const results: { id: string; success: boolean; error?: string }[] = [];
    for (const id of [...new Set(ids)]) {
      try {
        await this.remove(id, force);
        results.push({ id, success: true });
      } catch (err) {
        results.push({
          id,
          success: false,
          error: (err as Error).message,
        });
      }
    }
    const succeeded = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;
    return { succeeded, failed, results };
  }

  // ── Platform-operator access (console tenant media) ───────────────
  //
  // Served only through the internal service-token endpoint
  // (entitlements/internal-media.controller.ts), inside runWithTenant.
  // These methods DELEGATE to the tenant library's own operations
  // (findAll / listFolders / findOne / renameMedia / moveMedia) — the
  // folder model is the tenant one (media-folders.ts): `Media.folder`
  // is the path below `tenants/<tenantId>/`, '' is the library root,
  // built-in roots are products / branding / inbox, everything else
  // is `general`. `tenantId` below is used ONLY to build the
  // presentation scope path `tenants/<tenantId>/<folder>`; tenancy
  // itself comes from the runWithTenant context (requireTenantId +
  // RLS), exactly as in findAll.
  //
  // Move is a LOGICAL move (folder column only — the URL never
  // changes, so attached files keep working). Rename is PHYSICAL
  // (storage object + URL change with the name, extension kept), so
  // renameMedia refuses attached files (409). Upload stays in the
  // tenant's own admin (no tenant user to attribute an operator
  // upload to, and storage limits are enforced there).

  async listForOperator(
    tenantId: string,
    query: {
      search?: string;
      type?: string;
      category?: string;
      folder?: string;
      page?: number;
      perPage?: number;
    },
  ) {
    const page = Math.max(1, Math.floor(query.page ?? 1) || 1);
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 48) || 48),
    );
    const result = await this.findAll({
      search: query.search,
      type: query.type,
      category: query.category,
      folder: query.folder,
      page,
      perPage,
    });
    return {
      data: result.data.map((row) => this.operatorViewOf(row, tenantId)),
      meta: { ...result.meta, page, perPage },
    };
  }

  async foldersForOperator(tenantId: string) {
    const drizzle = this.drizzleRead(tenantId);
    // Audit round2-B: aggregate in the DB (one row per distinct
    // mimeType) instead of loading every Media row to count kinds.
    const [tree, groups] = await Promise.all([
      this.listFolders(),
      drizzle
        ? drizzle.operatorMediaStats(tenantId)
        : this.prisma.media
            .groupBy({
              by: ['mimeType'],
              where: { tenantId },
              _count: { _all: true },
              _sum: { size: true },
            })
            .then((rows) =>
              rows.map((r) => ({
                mimeType: r.mimeType,
                files: r._count._all,
                bytes: r._sum.size ?? 0,
              })),
            ),
    ]);
    const byKind = { image: 0, video: 0, audio: 0, other: 0 };
    let totalBytes = 0;
    let totalFiles = 0;
    for (const group of groups) {
      totalBytes += group.bytes;
      totalFiles += group.files;
      if (group.mimeType.startsWith('image/')) byKind.image += group.files;
      else if (group.mimeType.startsWith('video/')) byKind.video += group.files;
      else if (group.mimeType.startsWith('audio/')) byKind.audio += group.files;
      else byKind.other += group.files;
    }
    return {
      folders: tree.folders,
      rootFileCount: tree.rootFileCount,
      totalFiles,
      totalBytes,
      byKind,
    };
  }

  async detailForOperator(tenantId: string, id: string) {
    const row = await this.findOne(id);
    return this.operatorViewOf(row, tenantId);
  }

  /** Operator rename — delegates to renameMedia (physical, 409 while attached). */
  async renameForOperator(tenantId: string, id: string, filename: string) {
    await this.renameMedia(id, filename);
    return this.detailForOperator(tenantId, id);
  }

  /** Operator move — delegates to moveMedia (logical: folder column only, URL unchanged). */
  async moveForOperator(tenantId: string, id: string, folder: string) {
    await this.moveMedia(id, folder);
    return this.detailForOperator(tenantId, id);
  }

  /** Raw bytes for the operator content proxy (never a public URL). */
  async contentForOperator(id: string) {
    const media = await this.findOne(id);
    const key = storageKeyFromUrl(media.url)?.key;
    if (!key) {
      throw new NotFoundException('Media file has no readable storage key.');
    }
    let bytes: Buffer;
    try {
      bytes = await this.storage.read(key);
    } catch {
      throw new NotFoundException('Media file not found in storage.');
    }
    return { bytes, mimeType: media.mimeType, filename: media.filename };
  }

  private operatorViewOf(
    row: {
      id: string;
      filename: string;
      url: string;
      mimeType: string;
      size: number;
      alt?: string | null;
      width?: number | null;
      height?: number | null;
      createdAt: Date | string;
      folder?: string;
      category?: MediaCategoryId;
      attachments: { entityType: string; entityId: string }[];
      _count?: { attachments: number };
    },
    tenantId: string,
  ) {
    const folder = (row as { folder?: string }).folder ?? '';
    const category =
      (row as { category?: MediaCategoryId }).category ??
      categoryOfMedia(folder, row.attachments);
    const kind = row.mimeType.startsWith('image/')
      ? 'image'
      : row.mimeType.startsWith('video/')
        ? 'video'
        : row.mimeType.startsWith('audio/')
          ? 'audio'
          : 'other';
    return {
      id: row.id,
      filename: row.filename,
      url: row.url,
      mimeType: row.mimeType,
      kind,
      size: row.size,
      alt: row.alt ?? null,
      width: row.width ?? null,
      height: row.height ?? null,
      createdAt:
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : row.createdAt,
      attachments: row.attachments.map((a) => ({
        entityType: a.entityType,
        entityId: a.entityId,
      })),
      attachedCount: row._count?.attachments ?? row.attachments.length,
      category,
      folder,
      scopePath: folder
        ? `tenants/${tenantId}/${folder}`
        : `tenants/${tenantId}`,
    };
  }

  async attach(mediaId: string, entityType: string, entityId: string) {
    // Unvalidated body: missing entity fields reached Prisma and 500'd.
    if (!entityType?.trim() || !entityId?.trim()) {
      throw new BadRequestException('entityType and entityId are required');
    }
    const tenantId = requireTenantId();
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) return drizzle.attach(tenantId, mediaId, entityType, entityId);
    const media = await this.prisma.media.findFirst({
      where: { id: mediaId, tenantId },
      select: { id: true },
    });
    if (!media) throw new NotFoundException('Media not found');
    return this.prisma.mediaAttachment.upsert({
      where: { mediaId_entityType_entityId: { mediaId, entityType, entityId } },
      create: { mediaId, entityType, entityId },
      update: {},
    });
  }

  async detach(mediaId: string, entityType: string, entityId: string) {
    if (!entityType?.trim() || !entityId?.trim()) {
      throw new BadRequestException('entityType and entityId are required');
    }
    const tenantId = requireTenantId();
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) {
      await drizzle.detach(tenantId, mediaId, entityType, entityId);
      return { message: 'Detached' };
    }
    const media = await this.prisma.media.findFirst({
      where: { id: mediaId, tenantId },
      select: { id: true },
    });
    if (!media) throw new NotFoundException('Media not found');
    await this.prisma.mediaAttachment.deleteMany({
      where: { mediaId, entityType, entityId },
    });
    return { message: 'Detached' };
  }

  async detachAll(entityType: string, entityId: string) {
    // Internal cleanup callers (products/categories/combos/settings)
    // run inside tenant context; without one the Prisma path's
    // RLS-scoped deleteMany is preserved exactly (no new
    // tenant-context requirement), so the Drizzle leg only
    // engages when a validated tenant is already present.
    const tenantId = getTenantContext()?.tenantId;
    const drizzle = tenantId ? this.drizzleWrite(tenantId) : null;
    if (drizzle && tenantId) {
      await drizzle.detachAll(tenantId, entityType, entityId);
      return;
    }
    await this.prisma.mediaAttachment.deleteMany({
      where: { entityType, entityId },
    });
  }

  /**
   * Public — used by UploadController.uploadFromUrl AND internal auto-migration.
   * Downloads remote content, deduplicates by sha256 hash, persists to Media library.
   *
   * The download goes through SecureFetcher.fetchRaw (DNS-pinned): the old
   * code resolved the host, checked the IPs, then fetched with a fresh
   * unpinned lookup — a DNS TOCTOU that let a rebinding host answer the
   * check with a public IP and the fetch with a private one. The pinned
   * fetcher resolves once, connects only to the pinned address, and
   * verifies the socket's connected address matches.
   */
  /**
   * MIME gate for URL ingest. Images and videos are always allowed; audio
   * is allowed only into the `inbox` folder (live-chat voice notes).
   * `ingestFromMulter` keeps its own pre-existing gate (image / video /
   * audio), because the inbox visitor upload already classifies audio as
   * `voice` and stores it through there.
   */
  private assertIngestMime(mimeType: string, folder: string): void {
    if (mimeType.startsWith('image/') || mimeType.startsWith('video/')) return;
    if (mimeType.startsWith('audio/') && folder === 'inbox') return;
    throw new BadRequestException(
      folder === 'inbox'
        ? 'Only images, videos & voice notes allowed'
        : 'Only images & videos allowed',
    );
  }

  async ingestFromUrl(
    rawUrl: string,
    opts: {
      filename?: string;
      alt?: string;
      uploadedBy?: string;
      folder?: string;
    } = {},
  ): Promise<{
    id: string;
    url: string;
    filename: string;
    size: number;
    mimeType: string;
  }> {
    const tenantId = requireTenantId();
    const folder = normalizeFolder(opts.folder);
    const ingest = this.drizzleIngest(tenantId);
    const known = ingest
      ? await ingest.findBySourceUrl(tenantId, rawUrl)
      : await this.prisma.media.findFirst({
          where: { sourceUrl: rawUrl, tenantId },
          select: {
            id: true,
            url: true,
            filename: true,
            size: true,
            mimeType: true,
          },
        });
    if (known) return known;

    let fetched: {
      buffer: Buffer;
      contentType: string;
      statusCode: number;
      finalUrl: string;
    };
    try {
      fetched = await this.secureFetcher.fetchRaw(rawUrl, {
        maxBytes: REMOTE_INGEST_MAX_BYTES,
        totalTimeoutMs: REMOTE_INGEST_TIMEOUT_MS,
        userAgent: REMOTE_INGEST_USER_AGENT,
        accept: REMOTE_INGEST_ACCEPT,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('exceeds maximum size')) {
        throw new BadRequestException('Remote file too large (>25MB)');
      }
      throw new BadRequestException(`Failed to fetch URL: ${message}`);
    }

    const contentType =
      fetched.contentType.split(';')[0].trim().toLowerCase() ||
      'application/octet-stream';
    this.assertIngestMime(contentType, folder);
    // Size is enforced by the fetcher (Content-Length pre-check + streaming
    // cap); this is a defense-in-depth re-check on the received bytes.
    const buffer = fetched.buffer;
    if (buffer.length > REMOTE_INGEST_MAX_BYTES) {
      throw new BadRequestException('Remote file too large (>25MB)');
    }
    // Magic-bytes gate + dedup hash (Rust behind MEDIA_COMPUTE_RUST=1,
    // JS otherwise — identical verdict, hash and throw either way).
    const { sha256: hash } = await fingerprintIngest(buffer, contentType);

    if (ingest) {
      const reused = await ingest.reuseOrCloneByHash(tenantId, hash, rawUrl);
      if (reused) return reused;
    }
    const existing = ingest
      ? null
      : await this.prisma.media.findFirst({
          where: { hash, tenantId },
        });
    if (existing) {
      if (existing.sourceUrl !== rawUrl) {
        const created = await this.prisma.media.create({
          data: {
            filename: existing.filename,
            url: existing.url,
            mimeType: existing.mimeType,
            size: existing.size,
            hash,
            sourceUrl: rawUrl,
            folder: (existing as any).folder ?? '',
            // The file is byte-identical to `existing` (same hash), so its
            // derivative set on disk is the same too. The clone must inherit
            // the processing state + manifest + dimensions, otherwise it is
            // a READY row with no manifest and the storefront serves the raw
            // original for it forever.
            width: existing.width,
            height: existing.height,
            processingStatus: existing.processingStatus,
            derivativeManifest:
              (existing.derivativeManifest as Prisma.InputJsonValue | null) ??
              Prisma.DbNull,
            blurUrl: existing.blurUrl,
          },
        });
        return {
          id: created.id,
          url: created.url,
          filename: created.filename,
          size: created.size,
          mimeType: created.mimeType,
        };
      }
      return {
        id: existing.id,
        url: existing.url,
        filename: existing.filename,
        size: existing.size,
        mimeType: existing.mimeType,
      };
    }

    // The filename comes from the final URL (after redirects), not the
    // requested one — a redirect to a different filename must not keep
    // the old name.
    const finalPath = new URL(fetched.finalUrl).pathname;
    const inferredName =
      opts.filename?.trim() ||
      finalPath.split('/').pop()?.split('?')[0] ||
      `download${extname(finalPath) || '.jpg'}`;

    const result = await this.storage.uploadFromBuffer(
      buffer,
      inferredName,
      contentType,
      opts.filename?.trim() || undefined,
      folder,
    );

    if (!result.filename)
      throw new BadRequestException('Upload failed: missing filename');
    if (!result.url)
      throw new BadRequestException('Upload failed: missing url');
    if (!contentType)
      throw new BadRequestException('Upload failed: missing mimetype');
    if (result.size == null)
      throw new BadRequestException('Upload failed: missing size');

    this.logger.debug(
      `Creating media from URL: filename="${result.filename}" url="${result.url}" mimeType="${contentType}" size=${result.size} hash=${hash}`,
    );

    const created = ingest
      ? (
          await ingest.createIngested(tenantId, {
            filename: result.filename,
            url: result.url,
            mimeType: contentType,
            size: result.size,
            hash,
            alt: opts.alt,
            sourceUrl: rawUrl,
            uploadedBy: opts.uploadedBy,
            folder,
          })
        ).media
      : await this.prisma.media.create({
          data: {
            filename: result.filename,
            url: result.url,
            mimeType: contentType,
            size: result.size,
            hash,
            alt: opts.alt,
            sourceUrl: rawUrl,
            uploadedBy: opts.uploadedBy,
            folder,
            processingStatus: 'UPLOADED',
          },
        });
    this.mediaQueue
      .schedule(created.id)
      .catch((err) =>
        this.logger.error(
          `Failed to queue media processing for ${created.id}: ${(err as Error).message}`,
        ),
      );
    return {
      id: created.id,
      url: created.url,
      filename: created.filename,
      size: created.size,
      mimeType: created.mimeType,
    };
  }

  /**
   * Persist a freshly uploaded file (multer) into the Media library with hash dedup.
   * Returns the Media row — caller may reuse an existing row when content matches.
   */
  async ingestFromMulter(
    file: UploadFile & { path?: string },
    opts: {
      filename?: string;
      alt?: string;
      uploadedBy?: string;
      folder?: string;
    } = {},
  ): Promise<{
    id: string;
    url: string;
    filename: string;
    size: number;
    mimeType: string;
  }> {
    const tenantId = requireTenantId();
    const folder = normalizeFolder(opts.folder);
    if (!file?.buffer && !file?.path)
      throw new BadRequestException('No file uploaded');
    if (!file.buffer && file.path) {
      file.buffer = await readFile(file.path);
    }
    if (
      !file.mimetype?.startsWith('image/') &&
      !file.mimetype?.startsWith('video/') &&
      !file.mimetype?.startsWith('audio/')
    ) {
      throw new BadRequestException(
        'Only images, videos & voice messages allowed',
      );
    }
    const { sha256: hash } = await fingerprintIngest(
      file.buffer,
      file.mimetype,
    );
    const ingest = this.drizzleIngest(tenantId);
    const existing = ingest
      ? await ingest.findByHash(tenantId, hash)
      : await this.prisma.media.findFirst({
          where: { hash, tenantId },
        });
    if (existing) {
      if (file.path) await unlink(file.path).catch(() => {});
      return {
        id: existing.id,
        url: existing.url,
        filename: existing.filename,
        size: existing.size,
        mimeType: existing.mimeType,
      };
    }

    const result = await this.storage.upload(
      file,
      opts.filename?.trim() || undefined,
      folder,
    );
    if (file.path) await unlink(file.path).catch(() => {});

    if (!result.filename)
      throw new BadRequestException('Upload failed: missing filename');
    if (!result.url)
      throw new BadRequestException('Upload failed: missing url');
    if (!file.mimetype)
      throw new BadRequestException('Upload failed: missing mimetype');
    if (file.size == null)
      throw new BadRequestException('Upload failed: missing size');

    this.logger.debug(
      `Creating media: filename="${result.filename}" url="${result.url}" mimeType="${file.mimetype}" size=${file.size} hash=${hash}`,
    );

    const created = ingest
      ? (
          await ingest.createIngested(tenantId, {
            filename: result.filename,
            url: result.url,
            mimeType: file.mimetype,
            size: file.size,
            hash,
            alt: opts.alt,
            uploadedBy: opts.uploadedBy,
            folder,
          })
        ).media
      : await this.prisma.media.create({
          data: {
            filename: result.filename,
            url: result.url,
            mimeType: file.mimetype,
            size: file.size,
            hash,
            alt: opts.alt,
            uploadedBy: opts.uploadedBy,
            folder,
            processingStatus: 'UPLOADED',
          },
        });
    this.mediaQueue
      .schedule(created.id)
      .catch((err) =>
        this.logger.error(
          `Failed to queue media processing for ${created.id}: ${(err as Error).message}`,
        ),
      );
    return {
      id: created.id,
      url: created.url,
      filename: created.filename,
      size: created.size,
      mimeType: created.mimeType,
    };
  }

  /**
   * Resolve a list of URLs to Media rows.
   *
   * - Library URLs (/uploads/*, absolute backend URLs, or our R2 public URLs):
   *     look up existing Media. If none found, return null — entity will keep
   *     the URL but no attachment will be tracked.
   * - External URLs (anything starting with http(s):// pointing elsewhere):
   *     download via ingestFromUrl, return the new Media row.
   *
   * Returns parallel-array of { url, mediaId | null } where `url` is the
   * canonicalised library URL the caller should persist on the entity.
   */
  private async resolveOneUrl(
    trimmed: string,
    opts: { uploadedBy?: string },
  ): Promise<{ url: string; mediaId: string | null }> {
    const tenantId = requireTenantId();
    const fname = trimmed.split('/').pop()?.split('?')[0] || '';
    const ingest = this.drizzleIngest(tenantId);
    const known = ingest
      ? await ingest.resolveKnown(tenantId, trimmed, fname)
      : await this.prisma.media.findFirst({
          where: {
            tenantId,
            OR: [
              { url: trimmed },
              { sourceUrl: trimmed },
              ...(fname ? [{ filename: fname }] : []),
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, url: true },
        });

    if (known) {
      return { url: known.url, mediaId: known.id };
    }

    if (isLocalUrl(trimmed)) {
      return { url: trimmed, mediaId: null };
    }

    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const ingested = await this.ingestFromUrl(trimmed, {
          uploadedBy: opts.uploadedBy,
        });
        return { url: ingested.url, mediaId: ingested.id };
      } catch (err) {
        this.logger.warn(
          `Auto-migration failed for ${trimmed}: ${(err as Error).message}`,
        );
        return { url: trimmed, mediaId: null };
      }
    }

    return { url: trimmed, mediaId: null };
  }

  async resolveUrlsToMedia(
    urls: string[],
    opts: { uploadedBy?: string } = {},
  ): Promise<{ url: string; mediaId: string | null }[]> {
    const CONCURRENCY = 10;
    const results: (Promise<{
      url: string;
      mediaId: string | null;
    } | null> | null)[] = [];

    for (const raw of urls) {
      if (!raw) {
        results.push(null);
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        results.push(null);
        continue;
      }
      results.push(this.resolveOneUrl(trimmed, opts));
    }

    const resolved: { url: string; mediaId: string | null }[] = [];
    for (let i = 0; i < results.length; i += CONCURRENCY) {
      const batch = (await Promise.all(results.slice(i, i + CONCURRENCY))) as ({
        url: string;
        mediaId: string | null;
      } | null)[];
      for (const r of batch) {
        if (r) resolved.push(r);
      }
    }
    return resolved;
  }

  /**
   * Replace the attachment set for an entity with exactly `mediaIds`. Anything
   * else previously attached gets detached so orphans never linger.
   */
  async syncAttachments(
    entityType: string,
    entityId: string,
    mediaIds: string[],
  ) {
    const unique = Array.from(new Set(mediaIds.filter(Boolean)));
    const tenantId = getTenantContext()?.tenantId;
    const ingest = tenantId ? this.drizzleIngest(tenantId) : null;
    if (ingest && tenantId) {
      await ingest.syncAttachments(tenantId, entityType, entityId, unique);
      return;
    }
    await this.prisma.mediaAttachment.deleteMany({
      where: {
        entityType,
        entityId,
        mediaId: { notIn: unique.length ? unique : ['__none__'] },
      },
    });
    for (const mId of unique) {
      await this.prisma.mediaAttachment.upsert({
        where: {
          mediaId_entityType_entityId: { mediaId: mId, entityType, entityId },
        },
        create: { mediaId: mId, entityType, entityId },
        update: {},
      });
    }
  }

  /**
   * Convenience used by Products/Combos/Categories/SystemSettings on write:
   *   1. Resolves every URL to a Media row (auto-migrating external URLs).
   *   2. Returns the canonical URL list (caller persists it on the entity).
   *   3. Syncs MediaAttachment so the library reflects exactly what is in use.
   */
  async syncEntityImages(
    entityType: string,
    entityId: string,
    urls: string[],
    opts: { uploadedBy?: string } = {},
  ): Promise<string[]> {
    const resolved = await this.resolveUrlsToMedia(urls, opts);
    const mediaIds = resolved
      .map((r) => r.mediaId)
      .filter((id): id is string => !!id);
    await this.syncAttachments(entityType, entityId, mediaIds);
    return resolved.map((r) => r.url);
  }

  /**
   * Admin-callable: scan all known image-bearing entities, download any
   * external URLs into the library, and update entities to reference the
   * library URLs. Idempotent — safe to re-run.
   */
  async migrateOrphans(opts: { uploadedBy?: string } = {}): Promise<{
    scanned: number;
    migrated: number;
    failed: number;
  }> {
    let scanned = 0;
    let migrated = 0;
    let failed = 0;

    const scan = async (
      label: string,
      load: () => Promise<{ id: string; urls: string[] }[]>,
      persist: (id: string, urls: string[]) => Promise<void>,
    ) => {
      const items = await load();
      for (const item of items) {
        scanned += item.urls.length;
        const resolved = await this.resolveUrlsToMedia(item.urls, opts);
        const newUrls = resolved.map((r) => r.url);
        const changed = JSON.stringify(newUrls) !== JSON.stringify(item.urls);
        for (let i = 0; i < item.urls.length; i++) {
          if (item.urls[i] !== resolved[i]?.url) migrated++;
          if (!resolved[i]?.mediaId && /^https?:/i.test(item.urls[i])) failed++;
        }
        if (changed) {
          await persist(item.id, newUrls);
        }
        const mediaIds = resolved
          .map((r) => r.mediaId)
          .filter((id): id is string => !!id);
        await this.syncAttachments(label, item.id, mediaIds);
      }
    };

    await scan(
      'product',
      async () => {
        const list = await this.prisma.product.findMany({
          select: { id: true, images: true },
        });
        return list.map((p) => ({
          id: p.id,
          urls: Array.isArray(p.images) ? (p.images as string[]) : [],
        }));
      },
      async (id, urls) => {
        await this.prisma.product.update({
          where: { id },
          data: { images: urls as any },
        });
      },
    );

    await scan(
      'combo',
      async () => {
        const list = await this.prisma.combo.findMany({
          select: { id: true, image: true, images: true },
        });
        return list.map((c) => ({
          id: c.id,
          urls: [
            ...(c.image ? [c.image] : []),
            ...((Array.isArray(c.images) ? (c.images as string[]) : []) || []),
          ],
        }));
      },
      async (id, urls) => {
        await this.prisma.combo.update({
          where: { id },
          data: { image: urls[0] || null, images: urls.slice(1) as any },
        });
      },
    );

    await scan(
      'category',
      async () => {
        const list = await this.prisma.category.findMany({
          select: { id: true, image: true },
        });
        return list
          .filter((c) => !!c.image)
          .map((c) => ({ id: c.id, urls: [c.image as string] }));
      },
      async (id, urls) => {
        await this.prisma.category.update({
          where: { id },
          data: { image: urls[0] || null },
        });
      },
    );

    await scan(
      'variant',
      async () => {
        const list = await this.prisma.productVariant.findMany({
          select: { id: true, image: true },
        });
        return list
          .filter((v) => !!v.image)
          .map((v) => ({ id: v.id, urls: [v.image as string] }));
      },
      async (id, urls) => {
        await this.prisma.productVariant.update({
          where: { id },
          data: { image: urls[0] || null },
        });
      },
    );

    // Storefront hero slides & secondary banner
    const heroRow = await this.prisma.systemSetting.findFirst({
      where: { key: 'hero_slides' },
    });
    if (heroRow?.value) {
      try {
        const slides: { image: string; link?: string; alt?: string }[] =
          JSON.parse(heroRow.value);
        const urls = slides.map((s) => s.image).filter(Boolean);
        scanned += urls.length;
        const resolved = await this.resolveUrlsToMedia(urls, opts);
        let changed = false;
        const nextSlides = slides.map((s, i) => {
          if (s.image && resolved[i] && s.image !== resolved[i].url) {
            changed = true;
            migrated++;
          }
          return { ...s, image: resolved[i]?.url || s.image };
        });
        if (changed) {
          await this.prisma.systemSetting.update({
            where: { tenantId_key: tenantCompound({ key: 'hero_slides' }) },
            data: { value: JSON.stringify(nextSlides) },
          });
        }
        const mediaIds = resolved
          .map((r) => r.mediaId)
          .filter((id): id is string => !!id);
        await this.syncAttachments('storefront', 'hero_slides', mediaIds);
      } catch {
        /* ignore malformed */
      }
    }
    const sec = await this.prisma.systemSetting.findFirst({
      where: { key: 'hero_secondary_banner' },
    });
    if (sec?.value) {
      scanned++;
      const [r] = await this.resolveUrlsToMedia([sec.value], opts);
      if (r && r.url !== sec.value) {
        migrated++;
        await this.prisma.systemSetting.update({
          where: {
            tenantId_key: tenantCompound({ key: 'hero_secondary_banner' }),
          },
          data: { value: r.url },
        });
      }
      await this.syncAttachments(
        'storefront',
        'hero_secondary_banner',
        r?.mediaId ? [r.mediaId] : [],
      );
    }

    // Storefront store systems (logo images)
    const sysRow = await this.prisma.systemSetting.findFirst({
      where: { key: 'store_systems' },
    });
    if (sysRow?.value) {
      try {
        const systems: { logo?: string }[] = JSON.parse(sysRow.value);
        const urls = systems.map((s) => s.logo).filter((u): u is string => !!u);
        scanned += urls.length;
        const resolved = await this.resolveUrlsToMedia(urls, opts);
        let changed = false;
        const nextSystems = systems.map((s, i) => {
          if (s.logo && resolved[i] && s.logo !== resolved[i].url) {
            changed = true;
            migrated++;
          }
          return { ...s, logo: resolved[i]?.url || s.logo };
        });
        if (changed) {
          await this.prisma.systemSetting.update({
            where: { tenantId_key: tenantCompound({ key: 'store_systems' }) },
            data: { value: JSON.stringify(nextSystems) },
          });
        }
        const mediaIds = resolved
          .map((r) => r.mediaId)
          .filter((id): id is string => !!id);
        await this.syncAttachments('storefront', 'store_systems', mediaIds);
      } catch {
        /* ignore malformed */
      }
    }

    // Single-value image URL settings
    for (const key of [
      'storefront_og_image',
      'storefront_favicon',
      'admin_favicon',
    ] as const) {
      const row = await this.prisma.systemSetting.findFirst({
        where: { key },
      });
      if (row?.value) {
        scanned++;
        const [r] = await this.resolveUrlsToMedia([row.value], opts);
        if (r && r.url !== row.value) {
          migrated++;
          await this.prisma.systemSetting.update({
            where: { tenantId_key: tenantCompound({ key }) },
            data: { value: r.url },
          });
        }
        await this.syncAttachments(
          'storefront',
          key,
          r?.mediaId ? [r.mediaId] : [],
        );
      }
    }

    this.logger.log(
      `Media migration: scanned=${scanned} migrated=${migrated} failed=${failed}`,
    );
    return { scanned, migrated, failed };
  }

  async backfill(opts?: {
    batchSize?: number;
    max?: number;
  }): Promise<{ queued: number }> {
    return this.mediaQueue.backfill(opts);
  }

  async backfillAvif(opts?: {
    batchSize?: number;
    max?: number;
    dryRun?: boolean;
  }): Promise<{ queued: number; scanned: number; missing: number }> {
    return this.mediaQueue.backfillAvif(opts);
  }

  async backfillMissingDerivatives(opts?: {
    batchSize?: number;
    max?: number;
    dryRun?: boolean;
  }): Promise<{ queued: number; scanned: number; missing: number }> {
    return this.mediaQueue.backfillMissingDerivatives(opts);
  }

  async recoverStuck(sinceMinutes?: number): Promise<{ recovered: number }> {
    return this.mediaQueue.recoverStuck(sinceMinutes);
  }

  async reprocess(mediaId: string): Promise<void> {
    const tenantId = requireTenantId();
    const media = await this.prisma.media.findFirst({
      where: { id: mediaId, tenantId },
      select: { id: true, derivativeManifest: true },
    });
    if (!media) throw new NotFoundException('Media not found');
    await this.prisma.media.update({
      where: { id: mediaId },
      data: {
        processingStatus: 'UPLOADED',
        processingError: null,
        derivativeManifest: Prisma.DbNull,
        blurUrl: null,
        updatedAt: new Date(),
      },
    });
    await this.mediaQueue.deleteDerivatives(mediaId, media.derivativeManifest);
    await this.mediaQueue.schedule(mediaId);
    this.logger.log(`Queued reprocess for media ${mediaId}`);
  }

  async reprocessFailed(batchSize = 50): Promise<{ queued: number }> {
    const tenantId = requireTenantId();
    const failed = await this.prisma.media.findMany({
      where: { processingStatus: 'FAILED', tenantId },
      take: batchSize,
      select: { id: true, derivativeManifest: true },
    });
    for (const media of failed) {
      await this.prisma.media.update({
        where: { id: media.id },
        data: {
          processingStatus: 'UPLOADED',
          processingError: null,
          derivativeManifest: Prisma.DbNull,
          blurUrl: null,
          updatedAt: new Date(),
        },
      });
      await this.mediaQueue.deleteDerivatives(
        media.id,
        media.derivativeManifest,
      );
      await this.mediaQueue.schedule(media.id);
    }
    this.logger.log(`Queued reprocess for ${failed.length} failed media`);
    return { queued: failed.length };
  }

  // ── Folders ──────────────────────────────────────────────────────────
  // The folder tree is the union of: built-in category roots (always
  // listed, even empty), tenant-created MediaFolder rows (so empty
  // custom folders survive), and distinct Media.folder values (legacy
  // rows and folders whose row was removed). Counts come from Media
  // rows only. Moving a file between folders is logical (folder column
  // only — see media-folders.ts): its URL never changes, so attached
  // files keep working. Renaming a file is physical (storage object +
  // URL), so it is refused while the file is attached.

  async listFolders(): Promise<{
    folders: {
      path: string;
      name: string;
      parent: string;
      depth: number;
      builtin: boolean;
      fileCount: number;
      totalCount: number;
    }[];
    rootFileCount: number;
  }> {
    const tenantId = requireTenantId();
    const drizzle = this.drizzleRead(tenantId);
    // Audit round2-B: one grouped row per distinct folder (served by
    // the [tenantId, folder] index) instead of one row per Media file
    // plus an O(folders x files) filter pass below.
    const { folderPaths, folderCounts } = drizzle
      ? await drizzle.listFolderRows(tenantId)
      : await Promise.all([
          this.prisma.mediaFolder.findMany({
            where: { tenantId },
            select: { path: true },
          }),
          this.prisma.media.groupBy({
            by: ['folder'],
            where: { tenantId },
            _count: { _all: true },
          }),
        ]).then(([folderRows, grouped]) => ({
          folderPaths: folderRows.map((r: any) => r.path as string),
          folderCounts: grouped.map((r) => ({
            folder: r.folder as string,
            count: r._count._all,
          })),
        }));
    const mediaFolders = folderCounts.map((r) => r.folder);
    const paths = new Set<string>([
      ...BUILTIN_CATEGORY_IDS,
      ...folderPaths,
      ...mediaFolders,
    ]);
    // A nested folder implies its ancestors (a row for `a/b` without a
    // row for `a` still shows `a` in the tree).
    for (const path of [...paths]) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        paths.add(parts.slice(0, i).join('/'));
      }
    }
    paths.delete('');
    const folders = [...paths].sort().map((path) => {
      const parts = path.split('/');
      let direct = 0;
      let total = 0;
      for (const row of folderCounts) {
        if (row.folder === path) {
          direct += row.count;
          total += row.count;
        } else if (row.folder.startsWith(`${path}/`)) {
          total += row.count;
        }
      }
      return {
        path,
        name: parts[parts.length - 1],
        parent: parts.length > 1 ? parts.slice(0, -1).join('/') : '',
        depth: parts.length,
        builtin: parts.length === 1 && BUILTIN_CATEGORY_IDS.has(path),
        fileCount: direct,
        totalCount: total,
      };
    });
    return {
      folders,
      rootFileCount:
        folderCounts.find((r) => r.folder === '')?.count ?? 0,
    };
  }

  async createFolder(rawPath: string): Promise<{ path: string }> {
    const tenantId = requireTenantId();
    const path = normalizeFolder(rawPath);
    if (path === '') throw new BadRequestException('Folder name is required');
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) {
      await drizzle.createFolder(tenantId, path);
      return { path };
    }
    const existing = await this.prisma.mediaFolder.findFirst({
      where: { tenantId, path },
      select: { id: true },
    });
    const mediaInFolder = await this.prisma.media.findFirst({
      where: { tenantId, folder: path },
      select: { id: true },
    });
    if (existing || mediaInFolder || BUILTIN_CATEGORY_IDS.has(path)) {
      throw new ConflictException(`Folder "${path}" already exists`);
    }
    // Create missing ancestors too, so the tree never shows a folder
    // whose parent is missing.
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/');
      if (BUILTIN_CATEGORY_IDS.has(ancestor)) continue;
      await this.prisma.mediaFolder.upsert({
        where: { tenantId_path: { tenantId, path: ancestor } },
        create: { path: ancestor },
        update: {},
      });
    }
    return { path };
  }

  async renameFolder(
    fromRaw: string,
    toRaw: string,
  ): Promise<{ path: string }> {
    const tenantId = requireTenantId();
    const from = normalizeFolder(fromRaw);
    const to = normalizeFolder(toRaw);
    if (from === '')
      throw new BadRequestException('Cannot rename the library root');
    if (to === '') throw new BadRequestException('Folder name is required');
    if (from === to) return { path: to };
    if (BUILTIN_CATEGORY_IDS.has(from)) {
      throw new BadRequestException(`Cannot rename the "${from}" category`);
    }
    if (to === from || to.startsWith(`${from}/`)) {
      throw new BadRequestException('A folder cannot be moved inside itself');
    }
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) {
      await drizzle.renameFolder(tenantId, from, to);
      return { path: to };
    }
    const sourceRow = await this.prisma.mediaFolder.findFirst({
      where: { tenantId, path: from },
      select: { id: true },
    });
    const sourceMedia = await this.prisma.media.findFirst({
      where: {
        tenantId,
        OR: [{ folder: from }, { folder: { startsWith: `${from}/` } }],
      },
      select: { id: true },
    });
    if (!sourceRow && !sourceMedia) {
      throw new NotFoundException('Folder not found');
    }
    const targetRow = await this.prisma.mediaFolder.findFirst({
      where: { tenantId, path: to },
      select: { id: true },
    });
    const targetMedia = await this.prisma.media.findFirst({
      where: { tenantId, folder: to },
      select: { id: true },
    });
    if (targetRow || targetMedia) {
      throw new ConflictException(`Folder "${to}" already exists`);
    }
    // Re-point every distinct folder value under `from`, then the folder
    // rows themselves. Sequential (not one transaction): a failure
    // mid-way leaves the old path partly renamed, which the next rename
    // can repair — and no file URL ever changes, so nothing breaks.
    const affected = await this.prisma.media.findMany({
      where: {
        tenantId,
        OR: [{ folder: from }, { folder: { startsWith: `${from}/` } }],
      },
      select: { folder: true },
      distinct: ['folder'],
    });
    for (const row of affected) {
      const next = `${to}${(row.folder as string).slice(from.length)}`;
      await this.prisma.media.updateMany({
        where: { tenantId, folder: row.folder },
        data: { folder: next },
      });
    }
    const folderRows = await this.prisma.mediaFolder.findMany({
      where: {
        tenantId,
        OR: [{ path: from }, { path: { startsWith: `${from}/` } }],
      },
      select: { id: true, path: true },
    });
    for (const row of folderRows) {
      const next = `${to}${(row.path as string).slice(from.length)}`;
      await this.prisma.mediaFolder.upsert({
        where: { tenantId_path: { tenantId, path: next } },
        create: { path: next },
        update: {},
      });
      await this.prisma.mediaFolder.delete({ where: { id: row.id } });
    }
    return { path: to };
  }

  async deleteFolder(rawPath: string): Promise<{ message: string }> {
    const tenantId = requireTenantId();
    const path = normalizeFolder(rawPath);
    if (path === '')
      throw new BadRequestException('Cannot delete the library root');
    if (BUILTIN_CATEGORY_IDS.has(path)) {
      throw new BadRequestException(`Cannot delete the "${path}" category`);
    }
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) {
      await drizzle.deleteFolder(tenantId, path);
      return { message: 'Folder deleted' };
    }
    const mediaInSubtree = await this.prisma.media.findFirst({
      where: {
        tenantId,
        OR: [{ folder: path }, { folder: { startsWith: `${path}/` } }],
      },
      select: { id: true },
    });
    const subfolders = await this.prisma.mediaFolder.findFirst({
      where: {
        tenantId,
        path: { startsWith: `${path}/` },
      },
      select: { id: true },
    });
    if (mediaInSubtree || subfolders) {
      throw new ConflictException(
        'Folder is not empty — move or delete its contents first',
      );
    }
    const row = await this.prisma.mediaFolder.findFirst({
      where: { tenantId, path },
      select: { id: true },
    });
    if (!row) throw new NotFoundException('Folder not found');
    await this.prisma.mediaFolder.delete({ where: { id: row.id } });
    return { message: 'Folder deleted' };
  }

  async moveMedia(id: string, rawFolder: string) {
    const tenantId = requireTenantId();
    const folder = normalizeFolder(rawFolder);
    const drizzle = this.drizzleWrite(tenantId);
    if (drizzle) return drizzle.moveMedia(tenantId, id, folder);
    const media = await this.prisma.media.findFirst({
      where: { id, tenantId },
      select: { id: true },
    });
    if (!media) throw new NotFoundException('Media not found');
    return this.prisma.media.update({
      where: { id },
      data: { folder },
    });
  }

  /**
   * Rename a file's display name. The stored key and URL change with it
   * (same folder, same extension — the extension always comes from the
   * stored MIME type, never from the new name), so attached files are
   * refused: products / storefront settings reference the old URL.
   * Rename the display label via `updateMeta` (`alt`) instead, or
   * detach first.
   */
  async renameMedia(id: string, rawName: string) {
    const tenantId = requireTenantId();
    const media = await this.prisma.media.findFirst({
      where: { id, tenantId },
      include: { _count: { select: { attachments: true } } },
    });
    if (!media) throw new NotFoundException('Media not found');
    if (media._count.attachments > 0) {
      throw new ConflictException(
        'Media is attached — detach it before renaming, or change its display label instead',
      );
    }
    const oldKey = (media as any).filename as string;
    const oldBase = oldKey.split('/').pop() ?? '';
    const ext = oldBase.includes('.')
      ? oldBase.slice(oldBase.lastIndexOf('.'))
      : '';
    const name = (rawName ?? '').trim();
    if (!name || name.includes('/') || name.includes('\\')) {
      throw new BadRequestException('A file name cannot contain a path');
    }
    if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) {
      throw new BadRequestException(
        `File name must keep its "${ext}" extension`,
      );
    }
    const cleanBase = name
      .replace(/[^a-zA-Z0-9_. -]/g, '')
      .trim()
      .slice(0, 100);
    if (!cleanBase || cleanBase === oldBase) {
      throw new BadRequestException('Enter a different file name');
    }
    const prefix = oldKey.includes('/')
      ? oldKey.slice(0, oldKey.lastIndexOf('/') + 1)
      : '';
    const newKey = `${prefix}${cleanBase}`;
    const newFilename = await this.storage.resolveFilename(newKey);
    // New-form URLs (`/api/files?key=<url-encoded key>`) carry the key
    // encoded, so a plain string replace of the raw key never matches —
    // rebuild the delivery URL from the new key. Legacy URLs
    // (`/uploads/<key>` or an R2 public URL) embed the raw key.
    const newUrl = media.url.includes('/api/files?')
      ? buildFileUrl(newFilename)
      : media.url.replace(oldKey, newFilename);
    if (!media.url.includes('/api/files?') && !media.url.includes(oldKey)) {
      throw new BadRequestException('Could not rename this file');
    }
    await this.storage.renameObject(oldKey, newFilename);
    return this.prisma.media.update({
      where: { id },
      data: { filename: newFilename, url: newUrl },
    });
  }
}
