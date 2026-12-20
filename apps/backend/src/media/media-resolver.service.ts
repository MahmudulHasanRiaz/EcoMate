import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  MediaPinnedDrizzleRepository,
  MediaPinnedClient,
} from './media-pinned-drizzle.repository';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import { MediaDrizzleRepository } from './media-drizzle.repository';

export interface MediaDerivatives {
  derivativeManifest: Record<string, string> | null;
  blurUrl: string | null;
  updatedAt: Date;
}

export type DerivativeMap = Record<string, MediaDerivatives>;

@Injectable()
export class MediaResolverService {
  private readonly drizzleReads?: MediaDrizzleRepository;

  /**
   * Dual-path derivative lookup (packet11-D, 'media.reads'
   * closure). DatabaseService/ClosureFlagsService are optional:
   * modules that provide this resolver directly without importing
   * DatabaseModule/ClosureFlagsModule (system-settings today)
   * keep the Prisma path — flags unwired means fail-to-Prisma,
   * exactly as MediaService behaves there. MediaModule and
   * CategoriesModule import both, so product/category/cms
   * derivative enrichment flips with the closure.
   *
   * Tenant rule: the Prisma query has no tenant predicate and
   * relies on RLS when a tenant context exists; with no tenant
   * context (public/central surfaces) it reads unscoped. The
   * Drizzle path therefore only runs with a validated tenant
   * from request context (never from the url input) and adds
   * tenant_id = $1; no tenant = Prisma path unchanged, so
   * public behaviour cannot narrow or break on flip. Enabled
   * with a tenant but no DatabaseService wired is a
   * misconfiguration and throws rather than silently serving
   * Prisma (MediaService contract).
   */
  private pinnedRepo?: MediaPinnedDrizzleRepository;
  private pinnedClient(): any {
    if (!this.pinnedRepo) {
      const database =
        (this as any).pinnedDatabase ?? (this as any).database;
      if (database)
        this.pinnedRepo = new MediaPinnedDrizzleRepository(database);
    }
    return MediaPinnedClient(this.pinnedRepo, this.legacyClient);
  }

  constructor(
    private readonly legacyClient: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private readonly pinnedDatabase?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = this.pinnedDatabase
      ? new MediaDrizzleRepository(this.pinnedDatabase)
      : undefined;
  }

  async resolve(urls: string[]): Promise<DerivativeMap> {
    const unique = [...new Set(urls.filter(Boolean))];
    if (unique.length === 0) return {};

    const tenantId = getTenantContext()?.tenantId;
    let media: {
      url: string;
      derivativeManifest: unknown;
      blurUrl: string | null;
      updatedAt: Date;
    }[];
    if (tenantId && this.flags?.isClosureEnabled('media.reads', tenantId)) {
      if (!this.drizzleReads) {
        throw new Error(
          'Closure "media.reads" is enabled but DatabaseService ' +
            'is not wired for MediaResolverService; refusing to ' +
            'silently fall back to Prisma',
        );
      }
      media = await this.drizzleReads.resolveDerivatives(tenantId, unique);
    } else {
      media = await this.pinnedClient().media.findMany({
        where: { url: { in: unique } },
        select: {
          url: true,
          derivativeManifest: true,
          blurUrl: true,
          updatedAt: true,
        },
      });
    }

    const map: DerivativeMap = {};
    for (const m of media) {
      map[m.url] = {
        derivativeManifest: m.derivativeManifest as Record<string, string> | null,
        blurUrl: m.blurUrl,
        updatedAt: m.updatedAt,
      };
    }
    return map;
  }

  resolveBest(
    manifest: Record<string, string> | null | undefined,
    variant: 'thumbnail' | 'small' | 'medium' | 'large',
  ): string | null {
    return manifest?.[variant] ?? null;
  }

  /**
   * Format-aware resolution (P3). Manifest keys are additive:
   * `<variant>` = WebP, `<variant>_avif` = AVIF, `<variant>_jpg` = JPEG.
   * Asking for 'avif' on a pre-P3 manifest (no `_avif` key) falls back
   * to the WebP URL — old media keep working until backfilled.
   */
  resolveFormat(
    manifest: Record<string, string> | null | undefined,
    variant: 'thumbnail' | 'small' | 'medium' | 'large',
    format: 'avif' | 'webp' | 'jpeg' = 'webp',
  ): string | null {
    if (!manifest) return null;
    if (format === 'avif') return manifest[`${variant}_avif`] ?? manifest[variant] ?? null;
    if (format === 'jpeg') return manifest[`${variant}_jpg`] ?? manifest[variant] ?? null;
    return manifest[variant] ?? null;
  }

  resolveBlur(
    derivatives: MediaDerivatives | undefined,
  ): string | null {
    return derivatives?.blurUrl ?? null;
  }
}
