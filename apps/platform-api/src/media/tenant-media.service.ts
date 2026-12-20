import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { tenantSlugById } from './media.drizzle';

// P10-D shared guard pre-read sweep: loadTenant dual-paths
// under the EXISTING media.reads closure/purpose (SYSTEM
// identity — the proxy surface threads no operator into this
// service). The external proxy call + post-call audit stay
// Prisma/external exactly as before; only the gate read moves.
const MEDIA_READS_CLOSURE = 'media.reads' as PlatformClosureKey;
const MEDIA_READ_PURPOSE = 'media.read' as PlatformPurpose;
import { correlationHeaders } from '../observability/request-context';

const FETCH_TIMEOUT_MS = 10_000;
const LIST_MAX_PER_PAGE = 100;

export type TenantMediaKind = 'image' | 'video' | 'audio' | 'other';

/** Canonical tenant categories (media-folders.ts): general, not 'other'. */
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

export interface TenantMediaFolderNode {
  path: string;
  name: string;
  parent: string;
  depth: number;
  builtin: boolean;
  fileCount: number;
  totalCount: number;
}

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
  /** Derived subfolder within the category ('' = category root). */
  folder: string;
  /** Presentation scope path: `tenants/<tenantId>/<category>/<folder>`. */
  scopePath: string;
}

export interface TenantMediaListResponse {
  data: TenantMediaAsset[];
  meta: { total: number; page: number; perPage: number; totalPages: number };
}

export interface TenantMediaFoldersResponse {
  /** Tenant folder tree (Media.folder values + built-in roots + empty custom folders). */
  folders: TenantMediaFolderNode[];
  rootFileCount: number;
  totalFiles: number;
  totalBytes: number;
  byKind: Record<TenantMediaKind, number>;
}

export interface TenantMediaListParams {
  q?: string;
  type?: string;
  category?: string;
  folder?: string;
  page?: number;
  perPage?: number;
}

function apiBase(): string {
  const configured = (
    process.env.TENANT_BACKEND_URL || 'http://tenant-api:4000/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Console → tenant-backend proxy for the operator media library.
 *
 * Tenant files live in the tenant runtime's database/storage, not the
 * platform database — the platform has no Media rows of its own for
 * tenants. Every call below therefore:
 *  1. resolves the tenant from the PLATFORM database (unknown id → 404,
 *     so an operator can only browse tenants the platform owns), then
 *  2. calls the tenant backend's service-token internal endpoint
 *     (GET /internal/media, same channel + secret as UsageService).
 *
 * Reads are operator-scoped by the controller's role guard; mutations
 * are audit-logged here (tenantId + operator actor) because the tenant
 * runtime cannot attribute a platform-operator write to a tenant user.
 * Reads are NOT audit-logged — a list page would spam the audit log.
 *
 * Move IS proxied (logical move — folder column only, URL unchanged).
 * Upload is deliberately NOT proxied: as the platform operator there
 * is no tenant user to attribute it to, and storage limits are
 * enforced in the tenant's own admin.
 */
/**
 * PINNED on Prisma (P4-C): rename/move/delete are external HTTP
 * proxy calls carrying INTERNAL_SERVICE_SECRET; the only platform
 * DB writes are the post-call audit rows and the loadTenant gate
 * read. Converting the audit alone would make it fail-closed
 * AFTER the external mutation already happened (worse), and no
 * external call may run inside a tx — so no media.writes path here.
 */
@Injectable()
export class TenantMediaService {
  private readonly logger = new Logger(TenantMediaService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      MEDIA_READS_CLOSURE in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(MEDIA_READS_CLOSURE)
    );
  }

  async list(
    tenantId: string,
    params: TenantMediaListParams,
  ): Promise<TenantMediaListResponse> {
    const tenant = await this.loadTenant(tenantId);
    const query = this.listQuery(params);
    const payload = await this.callBackend<{ data?: unknown; meta?: unknown }>(
      tenant,
      '',
      query,
    );
    if (!Array.isArray(payload.data) || !payload.meta) {
      throw new BadGatewayException(
        'Tenant media returned an unexpected payload',
      );
    }
    return payload as TenantMediaListResponse;
  }

  async folders(tenantId: string): Promise<TenantMediaFoldersResponse> {
    const tenant = await this.loadTenant(tenantId);
    const payload = await this.callBackend<{
      folders?: unknown;
      categories?: unknown;
      totalFiles?: unknown;
    }>(tenant, '/folders');
    if (!Array.isArray(payload.folders)) {
      throw new BadGatewayException(
        'Tenant media folders returned an unexpected payload',
      );
    }
    return payload as TenantMediaFoldersResponse;
  }

  async detail(tenantId: string, id: string): Promise<TenantMediaAsset> {
    const tenant = await this.loadTenant(tenantId);
    const payload = await this.callBackend<{ id?: unknown }>(
      tenant,
      `/${encodeURIComponent(id)}`,
    );
    if (!payload.id) {
      throw new BadGatewayException('Tenant media returned an unexpected payload');
    }
    return payload as TenantMediaAsset;
  }

  async content(
    tenantId: string,
    id: string,
  ): Promise<{ bytes: Buffer; mimeType: string; filename: string }> {
    const tenant = await this.loadTenant(tenantId);
    const response = await this.fetchBackend(
      tenant,
      `/${encodeURIComponent(id)}/content`,
    );
    const bytes = Buffer.from(await response.arrayBuffer());
    const mimeType =
      response.headers.get('content-type') ?? 'application/octet-stream';
    const disposition = response.headers.get('content-disposition') ?? '';
    const filename =
      /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'file';
    return { bytes, mimeType, filename };
  }

  async rename(
    tenantId: string,
    id: string,
    filename: string,
    actorId?: string,
  ): Promise<TenantMediaAsset> {
    const next = (filename ?? '').trim();
    if (!next || next.length > 255 || /[/\\]/.test(next)) {
      throw new BadRequestException(
        'filename must be a plain file name (1–255 characters, no path separators).',
      );
    }
    const tenant = await this.loadTenant(tenantId);
    const before = await this.detail(tenantId, id).catch(() => null);
    const payload = await this.callBackend<{ id?: unknown }>(
      tenant,
      `/${encodeURIComponent(id)}/rename`,
      undefined,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: next }),
      },
    );
    if (!payload.id) {
      throw new BadGatewayException('Tenant media returned an unexpected payload');
    }
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant-media.rename',
      entity: 'TenantMedia',
      entityId: id,
      before: before ? { filename: before.filename } : undefined,
      after: { filename: next },
    });
    return payload as TenantMediaAsset;
  }

  async move(
    tenantId: string,
    id: string,
    folder: string,
    actorId?: string,
  ): Promise<TenantMediaAsset> {
    const tenant = await this.loadTenant(tenantId);
    const before = await this.detail(tenantId, id).catch(() => null);
    const payload = await this.callBackend<{ id?: unknown }>(
      tenant,
      `/${encodeURIComponent(id)}/move`,
      undefined,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: folder ?? '' }),
      },
    );
    if (!payload.id) {
      throw new BadGatewayException('Tenant media returned an unexpected payload');
    }
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant-media.move',
      entity: 'TenantMedia',
      entityId: id,
      before: before ? { folder: before.folder } : undefined,
      after: { folder: folder ?? '' },
    });
    return payload as TenantMediaAsset;
  }

  async delete(
    tenantId: string,
    id: string,
    force: boolean,
    actorId?: string,
  ): Promise<{ message: string }> {
    const tenant = await this.loadTenant(tenantId);
    const before = await this.detail(tenantId, id).catch(() => null);
    const payload = await this.callBackend<{ message?: unknown }>(
      tenant,
      `/${encodeURIComponent(id)}`,
      force ? { force: 'true' } : undefined,
      { method: 'DELETE' },
    );
    await this.audit.record({
      actorId,
      tenantId,
      action: 'tenant-media.delete',
      entity: 'TenantMedia',
      entityId: id,
      before: before
        ? {
            filename: before.filename,
            url: before.url,
            category: before.category,
          }
        : undefined,
      after: { force },
    });
    return { message: String(payload.message ?? 'Media deleted') };
  }

  private async loadTenant(tenantId: string) {
    const tenant = this.readsEnabled()
      ? await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'tenant-media',
            purpose: MEDIA_READ_PURPOSE,
            operationClass: 'read',
            tenantIds: [tenantId],
          }),
          (tx) => tenantSlugById(tx, tenantId),
        )
      : await this.prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { id: true, slug: true },
        });
    if (!tenant) throw new NotFoundException('Tenant not found.');
    return tenant;
  }

  private listQuery(params: TenantMediaListParams): Record<string, string> {
    const query: Record<string, string> = {};
    if (params.q?.trim()) query.q = params.q.trim();
    if (
      params.type &&
      ['image', 'video', 'audio', 'other'].includes(params.type)
    ) {
      query.type = params.type;
    }
    if (
      params.category &&
      (TENANT_MEDIA_CATEGORIES as readonly string[]).includes(params.category)
    ) {
      query.category = params.category;
    }
    if (params.folder?.trim()) query.folder = params.folder.trim();
    const page = Math.max(1, Math.floor(params.page ?? 1) || 1);
    const perPage = Math.min(
      LIST_MAX_PER_PAGE,
      Math.max(1, Math.floor(params.perPage ?? 48) || 48),
    );
    query.page = String(page);
    query.perPage = String(perPage);
    return query;
  }

  private async callBackend<T>(
    tenant: { id: string; slug: string },
    path: string,
    query?: Record<string, string>,
    init?: RequestInit,
  ): Promise<T> {
    const response = await this.fetchBackend(tenant, path, query, init);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new BadGatewayException('Tenant media returned invalid JSON');
    }
    return payload as T;
  }

  private async fetchBackend(
    tenant: { id: string; slug: string },
    path: string,
    query?: Record<string, string>,
    init?: RequestInit,
  ): Promise<Response> {
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new BadGatewayException(
        'INTERNAL_SERVICE_SECRET is not configured; tenant media is unavailable',
      );
    }
    const params = new URLSearchParams({
      tenantId: tenant.id,
      slug: tenant.slug,
      ...(query ?? {}),
    });
    const url = `${apiBase()}/internal/media${path}?${params.toString()}`;
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: {
          'x-platform-service-token': secret,
          ...correlationHeaders(),
          ...(init?.headers ?? {}),
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      throw new BadGatewayException(
        `Tenant media fetch failed: ${errorText(error)}`,
      );
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const status = response.status;
      if (status === 404) {
        throw new NotFoundException('Media not found.');
      }
      if (status === 400 || status === 422) {
        throw new BadRequestException(
          text ? text.slice(0, 300) : 'Tenant media request was rejected.',
        );
      }
      if (status === 409) {
        throw new ConflictException(
          text
            ? text.slice(0, 300)
            : 'Media is attached — detach it first or delete with force.',
        );
      }
      throw new BadGatewayException(
        `Tenant media HTTP ${status}${text ? `: ${text.slice(0, 300)}` : ''}`,
      );
    }
    return response;
  }
}
