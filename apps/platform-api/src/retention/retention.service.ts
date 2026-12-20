import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService, mintSystemContext, type PlatformClosureKey, type PlatformPurpose } from '../database';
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
    
    private readonly settings: SettingsService,
    private readonly media: MediaService,
    // retention.reads dual-path (flag OFF = Prisma byte-identical).
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private readsEnabled(): boolean {
    return !!(
      true
    );
  }

  /** Effective retention for one tenant (override > plan > 30d default). */
  async resolveTenantRetention(
    tenantId: string,
  ): Promise<MediaRetentionResolution & { tenantId: string }> {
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
    const haystack = (null);
    let deleted = 0;
    let skippedReferenced = 0;
    let errors = 0;

    const candidates = (await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'media-retention-sweep',
            purpose: RETENTION_READ_PURPOSE,
            operationClass: 'read',
          }),
          (tx) => retentionCandidatesRow(tx, cutoff),
        ));
    for (const candidate of candidates) {
      if (
        (candidate.referenced)
      ) {
        skippedReferenced += 1;
        continue;
      }
      try {
        const fresh = (await this.platformDb!.withPlatform(
              mintSystemContext({
                job: 'media-retention-sweep',
                purpose: RETENTION_READ_PURPOSE,
                operationClass: 'read',
              }),
              (tx) => retentionFreshAssetRow(tx, candidate.id),
            ));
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

  
}
