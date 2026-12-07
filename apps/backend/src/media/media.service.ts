import { tenantCompound, requireTenantId } from '../tenancy/tenant-context';
import { normalizeStorageFolder } from '../storage/storage-keys';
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
import { createHash } from 'crypto';
import { extname } from 'path';
import { readFile, unlink } from 'fs/promises';
import { validateMagicBytes } from '../common/utils/file-validation';
import { MediaQueueService } from './media-queue/media-queue.service';
import {
  SecureFetcher,
  defaultHttpTransport,
} from '../images/secure-fetcher';
import { defaultDns } from '../images/ip-classifier';

const REMOTE_INGEST_MAX_BYTES = 25 * 1024 * 1024;
const REMOTE_INGEST_TIMEOUT_MS = 20_000;
/** Some CDNs refuse non-browser user agents; media ingest uses a browser UA. */
const REMOTE_INGEST_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const REMOTE_INGEST_ACCEPT =
  'image/avif,image/webp,image/apng,image/svg+xml,image/*,video/*;q=0.8,*/*;q=0.5';


function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function isLocalUrl(url: string): boolean {
  return /^\/(uploads|api)\//.test(url) || url.startsWith('/uploads/');
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly secureFetcher: SecureFetcher;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly mediaQueue: MediaQueueService,
    @Optional()
    @Inject(SecureFetcher)
    secureFetcher?: SecureFetcher,
  ) {
    // Default: the shared DNS-pinned fetcher. Tests inject a mock; the
    // module does not register SecureFetcher as a provider, so @Optional
    // resolves to undefined in production and this default applies.
    this.secureFetcher =
      secureFetcher ?? new SecureFetcher(defaultDns, defaultHttpTransport);
  }

  /**
   * Tenant-scoped list. Tenancy is enforced twice: PostgreSQL RLS (the
   * `tenant_isolation` policy on Media, final boundary) AND an explicit
   * `tenantId` predicate here, so a query is never one missing RLS
   * setting — or one owner-role connection — away from leaking another
   * tenant's files. Every other method below scopes the same way.
   */
  async findAll(query: {
    page?: number;
    perPage?: number;
    search?: string;
    type?: string;
    attached?: string;
  }) {
    const tenantId = requireTenantId();
    const page = query.page || 1;
    const perPage = query.perPage || 24;
    const where: any = { tenantId };
    if (query.search)
      where.filename = { contains: query.search, mode: 'insensitive' };
    if (query.type === 'image') where.mimeType = { startsWith: 'image/' };
    if (query.type === 'video') where.mimeType = { startsWith: 'video/' };
    if (query.attached === 'yes') where.attachments = { some: {} };
    if (query.attached === 'no') where.attachments = { none: {} };

    const [data, total] = await Promise.all([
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
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async findOne(id: string) {
    const tenantId = requireTenantId();
    const media = await this.prisma.media.findFirst({
      where: { id, tenantId },
      include: { attachments: true, _count: { select: { attachments: true } } },
    });
    if (!media) throw new NotFoundException('Media not found');
    return media;
  }

  async updateMeta(id: string, dto: { alt?: string }) {
    const tenantId = requireTenantId();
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

    const productMap = new Map(products.map((p) => [p.id, p]));
    const comboMap = new Map(combos.map((c) => [c.id, c]));
    const categoryMap = new Map(categories.map((c) => [c.id, c]));
    const variantMap = new Map(variants.map((v) => [v.id, v]));

    const details: {
      entityType: string;
      entityId: string;
      entityName: string;
    }[] = [];
    for (const att of media.attachments) {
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
      throw new BadRequestException('Media storage key belongs to another tenant');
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
    const results: { id: string; success: boolean; error?: string }[] = [];
    for (const id of ids) {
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

  async attach(mediaId: string, entityType: string, entityId: string) {
    const tenantId = requireTenantId();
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
    const tenantId = requireTenantId();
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
    const folder = normalizeStorageFolder(opts.folder);
    const known = await this.prisma.media.findFirst({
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
    validateMagicBytes(buffer, contentType);
    const hash = sha256(buffer);

    const existing = await this.prisma.media.findFirst({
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

    const created = await this.prisma.media.create({
      data: {
        filename: result.filename,
        url: result.url,
        mimeType: contentType,
        size: result.size,
        hash,
        alt: opts.alt,
        sourceUrl: rawUrl,
        uploadedBy: opts.uploadedBy,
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
    const folder = normalizeStorageFolder(opts.folder);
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
      throw new BadRequestException('Only images, videos & voice messages allowed');
    }
    validateMagicBytes(file.buffer, file.mimetype);
    const hash = sha256(file.buffer);
    const existing = await this.prisma.media.findFirst({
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

    const created = await this.prisma.media.create({
      data: {
        filename: result.filename,
        url: result.url,
        mimeType: file.mimetype,
        size: file.size,
        hash,
        alt: opts.alt,
        uploadedBy: opts.uploadedBy,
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
    const known = await this.prisma.media.findFirst({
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
            where: { tenantId_key: tenantCompound({  key: 'hero_slides'  }) },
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
          where: { tenantId_key: tenantCompound({  key: 'hero_secondary_banner'  }) },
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
            where: { tenantId_key: tenantCompound({  key: 'store_systems'  }) },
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
            where: { tenantId_key: tenantCompound({  key  }) },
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

}
