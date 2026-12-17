import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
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
import { MediaService } from '../media/media.service';
import {
  retentionCandidatesRow,
  retentionFreshAssetRow,
  tenantRetentionData,
} from './retention.drizzle';

// Coordinator integration (P3): register 'retention.reads' in
// closure-flags.registry.ts + 'retention.read' in database.types.ts
// (PLATFORM_READ_ROLES, default 'read') + PLATFORM_DRIZZLE_
// CLOSURE_RETENTION_READS env companions, together. Until then
// the registry guard keeps every read on Prisma.
const RETENTION_READS_CLOSURE = 'retention.reads' as PlatformClosureKey;
const RETENTION_READ_PURPOSE = 'retention.read' as PlatformPurpose;
import { PlatformPrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  platformMediaCutoff,
  resolveMediaRetentionDays,
  type MediaRetentionResolution,
} from './retention';

/**
 * Media retention (Slice 3, 2026-12-07).
 *
 * Two surfaces, one policy:
 * - Tenant media (Unified Inbox attachments, owned by the tenant
 *   backend): resolved here per tenant — tenant override > plan
 *   `limits.mediaRetentionDays` > default 30 days — and served to the
 *   backend over the internal endpoint so the backend cleanup job
 *   expires each tenant's attachments on its own clock.
 * - Platform-owned media (console media library): deleted by
 *   `runPlatformMediaCleanup` once older than the console-configured
 *   retention in months (default 12). The platform job runner
 *   (BillingJobsService, hourly tick + POST /jobs/media-retention/run)
 *   owns the schedule; this service only does one bounded run.
 *
 * Platform cleanup NEVER deletes an asset the live site still
 * references: candidates whose id appears in published landing content,
 * case studies, blog posts, client reviews, branding settings, or a
 * user avatar are skipped (counted as `skippedReferenced`). The
 * reference check is a substring scan over the live payloads — a
 * 36-char UUID cannot collide by accident.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly settings: SettingsService,
    private readonly media: MediaService,
    // retention.reads dual-path (flag OFF = Prisma byte-identical).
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
      RETENTION_READS_CLOSURE in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(RETENTION_READS_CLOSURE)
    );
  }

  /** Effective retention for one tenant (override > plan > 30d default). */
  async resolveTenantRetention(
    tenantId: string,
  ): Promise<MediaRetentionResolution & { tenantId: string }> {
    if (this.readsEnabled()) {
      // Internal service-token surface: system identity, never a
      // fake operator (D2).
      const found = await this.platformDb!.withPlatform(
        mintSystemContext({
          job: 'internal-retention',
          purpose: RETENTION_READ_PURPOSE,
          operationClass: 'read',
        }),
        (tx) => tenantRetentionData(tx, tenantId),
      );
      if (!found) throw new NotFoundException('Tenant not found');
      const resolved = resolveMediaRetentionDays({
        tenantOverrideDays: found.mediaRetentionDays ?? null,
        planLimits: found.planLimits ?? null,
      });
      return { tenantId: found.id, ...resolved };
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        subscription: { include: { planVersion: true } },
        planVersion: true,
      },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const planVersion =
      tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
    const resolved = resolveMediaRetentionDays({
      tenantOverrideDays: tenant.mediaRetentionDays ?? null,
      planLimits: (planVersion?.limits as unknown) ?? null,
    });
    return { tenantId: tenant.id, ...resolved };
  }

  /** Platform media retention in months (console setting, default 12). */
  getPlatformRetentionMonths(): number {
    return this.settings.getRetentionSettings().platformMediaRetentionMonths;
  }

  /**
   * One bounded platform-media cleanup run. Idempotent: a candidate is
   * re-read and re-checked against the cutoff immediately before
   * delete, so a concurrent delete or a fresh reference is never
   * double-deleted. Deletes at most 100 assets per run; the hourly job
   * picks up the rest on the next tick.
   */
  async runPlatformMediaCleanup(now = new Date()): Promise<{
    deleted: number;
    skippedReferenced: number;
    errors: number;
    cutoff: string;
    retentionMonths: number;
  }> {
    const months = this.getPlatformRetentionMonths();
    const cutoff = platformMediaCutoff(months, now);
    // P11-B read legs (retention.reads SYSTEM, flag OFF = Prisma
    // haystack below byte-identical): candidate scan + referenced
    // flag in one read tx, fresh re-read per candidate. The
    // delete leg stays pinned (operator-only media.writes +
    // external object delete — see retention.drizzle header).
    const sqlReads = this.readsEnabled();
    const haystack = sqlReads
      ? null
      : await this.referencedMediaHaystack();
    let deleted = 0;
    let skippedReferenced = 0;
    let errors = 0;

    const candidates = sqlReads
      ? await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'media-retention-sweep',
            purpose: RETENTION_READ_PURPOSE,
            operationClass: 'read',
          }),
          (tx) => retentionCandidatesRow(tx, cutoff),
        )
      : (
          await this.prisma.mediaAsset.findMany({
            where: { createdAt: { lt: cutoff } },
            orderBy: { createdAt: 'asc' },
            take: 100,
            select: { id: true, createdAt: true },
          })
        ).map((row) => ({ ...row, referenced: false }));
    for (const candidate of candidates) {
      if (
        sqlReads
          ? candidate.referenced
          : haystack!.includes(candidate.id)
      ) {
        skippedReferenced += 1;
        continue;
      }
      try {
        const fresh = sqlReads
          ? await this.platformDb!.withPlatform(
              mintSystemContext({
                job: 'media-retention-sweep',
                purpose: RETENTION_READ_PURPOSE,
                operationClass: 'read',
              }),
              (tx) => retentionFreshAssetRow(tx, candidate.id),
            )
          : await this.prisma.mediaAsset.findUnique({
              where: { id: candidate.id },
              select: { createdAt: true },
            });
        if (!fresh || fresh.createdAt >= cutoff) continue;
        await this.media.delete(candidate.id, 'retention-cleanup');
        deleted += 1;
      } catch (err) {
        errors += 1;
        this.logger.warn(
          `Platform media retention: could not delete ${candidate.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (deleted > 0 || errors > 0) {
      this.logger.log(
        `Platform media retention: deleted ${deleted}, skipped ${skippedReferenced} referenced, ${errors} errors (cutoff ${cutoff.toISOString()}, ${months} months)`,
      );
    }
    return {
      deleted,
      skippedReferenced,
      errors,
      cutoff: cutoff.toISOString(),
      retentionMonths: months,
    };
  }

  /**
   * Live-site payloads serialised to one string. A candidate asset is
   * still referenced when its id appears in it: assets are served as
   * `/public/media/:id`, so the 36-char id appears verbatim. Covers
   * published landing content, case studies, blog posts, client
   * reviews, branding/platform settings, and user avatars.
   */
  private async referencedMediaHaystack(): Promise<string> {
    const [landing, cases, posts, reviews, settings, avatars] =
      await Promise.all([
        this.prisma.landingContent.findMany({
          where: { status: 'published', isActive: true },
          select: { value: true },
        }),
        this.prisma.caseStudy.findMany({
          where: { isPublished: true },
          select: {
            thumbnailUrl: true,
            thumbnailVideoUrl: true,
            featuredImageUrl: true,
            videoUrl: true,
            videos: true,
            galleryImages: true,
          },
        }),
        this.prisma.blogPost.findMany({
          where: { deletedAt: null, status: 'published' },
          select: {
            thumbnailUrl: true,
            thumbnailVideoUrl: true,
            featuredImageUrl: true,
            videoUrl: true,
            videos: true,
            galleryImages: true,
            galleryUrls: true,
            contentEn: true,
          },
        }),
        this.prisma.clientReview.findMany({
          where: { status: 'published' },
          select: {
            thumbnailUrl: true,
            thumbnailVideoUrl: true,
            logoUrl: true,
            videos: true,
            galleryImages: true,
          },
        }),
        this.prisma.platformSetting.findMany({
          select: { value: true },
        }),
        this.prisma.platformUser.findMany({
          where: { avatarKey: { not: null } },
          select: { avatarKey: true },
        }),
      ]);
    return JSON.stringify([
      landing,
      cases,
      posts,
      reviews,
      settings,
      avatars,
    ]);
  }
}
