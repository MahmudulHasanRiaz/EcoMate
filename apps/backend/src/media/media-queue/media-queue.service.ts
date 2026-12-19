import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { CacheService } from '../../cache/cache.service';
import { schedulersEnabled } from '../../common/worker-mode';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { storageKeyFromUrl } from '../../storage/storage-keys';
import { classifyManifests } from '../media-compute-rs.adapter';
import {
  runPerTenant,
  tenantJobPayload,
  TenantJobData,
} from '../../tenancy/tenant-job';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  MediaQueueDrizzleRepository,
  mediaQueueDrizzleScans,
} from './media-queue-drizzle.repository';
import { getTenantContext } from '../../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../../database/shadow';

const BACKUP_MAINTENANCE_CACHE_KEY = 'system:backup-maintenance';

export interface MediaJob extends TenantJobData {
  mediaId: string;
}

@Injectable()
export class MediaQueueService implements OnModuleInit {
  private readonly logger = new Logger(MediaQueueService.name);
  private readonly queueScansRepo?: MediaQueueDrizzleRepository;

  constructor(
    @InjectQueue('media') private mediaQueue: Queue,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly cache: CacheService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    // Packet62-G shadow (OFF): backfill page dual-read
    // compare only; MediaQueueModule imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.queueScansRepo = database
      ? new MediaQueueDrizzleRepository(database)
      : undefined;
  }

  async onModuleInit(): Promise<void> {
    // Worker split (WORKER_MODE): pause/resume + the recover scheduler +
    // the boot backfill are scheduler work — the api process owns them.
    // In `worker` mode this process only consumes jobs. (This also avoids
    // the multi-replica pause/resume race the comment below warns about:
    // with two processes, only one may decide pause vs resume.)
    if (!schedulersEnabled()) {
      this.logger.log(
        'Media queue scheduling skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    // Bull's queue pause is global. A second backend replica must not resume it
    // while another replica is taking a full snapshot or restoring one.
    const maintenanceRaw = await this.cache.get<{ mode?: string }>(
      BACKUP_MAINTENANCE_CACHE_KEY,
    );
    // Online backup does not pause media; only restore does.
    const maintenance = maintenanceRaw?.mode === 'restore' ? maintenanceRaw : null;
    let durableOwner = true;
    try {
      const hasControlTable = await this.prisma.rawSystemQuery<{ exists: boolean }>(
        `SELECT to_regclass('ecomate_control.backup_restore_operation') IS NOT NULL AS "exists"`,
      );
      let durableRestoring = false;
      if (hasControlTable[0]?.exists === true) {
        const restoreRows = await this.prisma.rawSystemQuery<{ active: boolean }>(
          `SELECT EXISTS (
            SELECT 1
            FROM "ecomate_control"."backup_restore_operation"
            WHERE "phase" IN ('preparing','database_committed','failed_after_commit')
          ) AS "active"`,
        );
        durableRestoring = restoreRows[0]?.active === true;
      }
      const sessionRows = await this.prisma.rawSystemQuery<{ active: boolean }>(
        `SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND application_name = 'ecomate-backup-restore'
        ) AS "active"`,
      );
      durableOwner =
        sessionRows[0]?.active === true || durableRestoring ||
        Boolean(
          await this.prisma.backupJob
            .findFirst({
              where: { status: 'restoring' },
              select: { id: true },
            })
            .catch(() => null),
        );
    } catch {
      // Fail closed while migrations/restore may make the lifecycle catalog
      // temporarily unavailable.
      durableOwner = true;
    }
    if (!maintenance && !durableOwner) {
      await this.mediaQueue.resume();
    } else {
      await this.mediaQueue.pause();
      this.logger.log('Media queue remains paused for backup maintenance');
    }
    // BullMQ 6 Job Scheduler (repeat removed in v6): upsert by the job
    // name as scheduler id — idempotent, replaces the old
    // removeRepeatable + add pair.
    await this.mediaQueue.upsertJobScheduler(
      'recover',
      { every: 300_000 },
      { name: 'recover', data: {}, opts: { attempts: 1 } },
    );
    this.logger.log('Registered periodic recovery job (every 5 minutes)');
    if (!maintenance && !durableOwner) {
      this.scheduleBootBackfill();
    }
  }

  /**
   * Self-heal pass shortly after boot: queue derivative generation for
   * media rows that have none (legacy rows the manual backfills skip) and
   * AVIF generation for pre-P3 manifests. Delayed and fire-and-forget so
   * startup is never blocked; the queue drains at its own concurrency.
   * Disable with MEDIA_BACKFILL_ON_BOOT=0.
   */
  private scheduleBootBackfill(): void {
    if (process.env.MEDIA_BACKFILL_ON_BOOT === '0') return;
    if (process.env.NODE_ENV === 'test') return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          let missingQueued = 0;
          let missingTotal = 0;
          let avifQueued = 0;
          let avifTotal = 0;
          await runPerTenant(this.tenantRegistry, async () => {
            const missing = await this.backfillMissingDerivatives();
            const avif = await this.backfillAvif();
            missingQueued += missing.queued;
            missingTotal += missing.missing;
            avifQueued += avif.queued;
            avifTotal += avif.missing;
          });
          this.logger.log(
            `Boot media backfill: missingDerivatives queued=${missingQueued}/${missingTotal}, avif queued=${avifQueued}/${avifTotal}`,
          );
        } catch (err) {
          this.logger.warn(
            `Boot media backfill failed: ${(err as Error).message}`,
          );
        }
      })();
    }, 30_000);
    timer.unref?.();
  }

  async pauseAndDrain(timeoutMs = 60_000): Promise<void> {
    await this.mediaQueue.pause();
    const deadline = Date.now() + timeoutMs;
    while ((await this.mediaQueue.getActiveCount()) > 0) {
      if (Date.now() >= deadline) {
        throw new Error(
          'Timed out waiting for active media processing before backup maintenance',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async resume(): Promise<void> {
    await this.mediaQueue.resume();
  }

  async schedule(
    mediaId: string,
    options: { priority?: number } = {},
  ): Promise<void> {
    await this.mediaQueue.add(
      'process',
      tenantJobPayload({ mediaId }) satisfies MediaJob,
      {
        jobId: `media-${mediaId}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: 1000,
        ...options,
      },
    );
  }

  async deleteDerivatives(
    mediaId: string,
    manifestSnapshot?: unknown,
  ): Promise<void> {
    // Packet36-A 'media.queue-scans' (flag OFF = Prisma below):
    // scan reads only; storage deletes stay outside any tx.
    const drizzle = mediaQueueDrizzleScans(this.database, this.flags);
    const manifestValue =
      manifestSnapshot === undefined
        ? drizzle
          ? await drizzle.repository.derivativeManifest(
              drizzle.tenantId,
              mediaId,
            )
          : (
              await this.prisma.media.findFirst({
                where: { id: mediaId },
                select: { derivativeManifest: true },
              })
            )?.derivativeManifest
        : manifestSnapshot;
    if (
      !manifestValue ||
      typeof manifestValue !== 'object' ||
      Array.isArray(manifestValue)
    ) {
      return;
    }

    const manifest = manifestValue as Record<string, unknown>;
    const r2Base = await this.getR2PublicBase();

    for (const url of Object.values(manifest)) {
      if (typeof url !== 'string') continue;
      // Manifest values are now stable /api/files?key=… URLs; legacy
      // rows still hold /uploads/… or R2 public-base URLs. The shared
      // parser resolves all of them to the storage key.
      const found = storageKeyFromUrl(url, { r2PublicUrl: r2Base });
      if (!found) continue;
      await this.storage.delete(found.key).catch((err) => {
        this.logger.warn(
          `Failed to delete derivative ${found.key} for media ${mediaId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    this.logger.log(`Cleaned up derivatives for media ${mediaId}`);
  }

  private async getR2PublicBase(): Promise<string | null> {
    try {
      const drizzle = mediaQueueDrizzleScans(this.database, this.flags);
      const value = drizzle
        ? await drizzle.repository.settingValue(
            drizzle.tenantId,
            'storage_r2_public_url',
          )
        : (
            await this.prisma.systemSetting.findFirst({
              where: { key: 'storage_r2_public_url' },
            })
          )?.value;
      if (value) return value.replace(/\/$/, '') + '/';
    } catch (err) {
      this.logger.warn(
        `Failed to load R2 public base; derivative cleanup may miss R2 keys: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return null;
  }

  async recoverStuck(sinceMinutes = 5): Promise<{ recovered: number }> {
    const cutoff = new Date(Date.now() - sinceMinutes * 60_000);
    const drizzle = mediaQueueDrizzleScans(this.database, this.flags);
    const stuck = drizzle
      ? await drizzle.repository.stuckMediaIds(drizzle.tenantId, cutoff, 200)
      : await this.prisma.media.findMany({
          where: {
            processingStatus: { in: ['UPLOADED', 'PROCESSING'] },
            updatedAt: { lt: cutoff },
          },
          take: 200,
          select: { id: true },
        });

    for (const media of stuck) {
      await this.schedule(media.id, { priority: 100 });
    }

    if (stuck.length > 0) {
      this.logger.log(`Recovery: re-queued ${stuck.length} stuck media`);
    }
    return { recovered: stuck.length };
  }

  async backfill(
    opts: { batchSize?: number; max?: number } = {},
  ): Promise<{ queued: number }> {
    const batchSize = Math.min(opts.batchSize ?? 50, 100);
    const maxEnqueue = opts.max ?? 10_000;
    let cursor: string | undefined;
    let queued = 0;

    while (queued < maxEnqueue) {
      const drizzle = mediaQueueDrizzleScans(this.database, this.flags);
      // Packet62-G shadow (OFF): UPLOADED page id dual-read
      // compare only (page cursor captured per iteration);
      // enqueue + other scan legs never dual-executed.
      const pageCursor = cursor;
      const prismaLeg = async () =>
        this.prisma.media.findMany({
          where: { processingStatus: 'UPLOADED' },
          ...(pageCursor
            ? { cursor: { id: pageCursor }, skip: 1 }
            : {}),
          take: batchSize,
          orderBy: { id: 'asc' },
          select: { id: true },
        });
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.queueScansRepo;
      const batch = drizzle
        ? await drizzle.repository.uploadedPage(
            drizzle.tenantId,
            pageCursor,
            batchSize,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'media.queue-scans',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.uploadedPage(tenantId, pageCursor, batchSize)
              : null,
          )) ?? (await prismaLeg()));

      if (batch.length === 0) break;

      const remaining = maxEnqueue - queued;
      const toEnqueue = batch.slice(0, remaining);

      for (const media of toEnqueue) {
        await this.schedule(media.id, { priority: 100 });
        queued++;
      }

      cursor = batch[batch.length - 1].id;
      if (toEnqueue.length < batch.length) break;
    }

    this.logger.log(`Backfill queued ${queued} media for processing`);
    return { queued };
  }

  /**
   * P3 backfill: re-queue READY image media whose manifest predates AVIF
   * (no `*_avif` keys) through the SAME 'process' job — the processor
   * regenerates identical WebP keys plus the AVIF siblings, so this is
   * idempotent and never clears the existing manifest first (WebP keeps
   * serving while a row waits). dryRun counts without queueing.
   */
  async backfillAvif(
    opts: { batchSize?: number; max?: number; dryRun?: boolean } = {},
  ): Promise<{ queued: number; scanned: number; missing: number }> {
    const batchSize = Math.min(opts.batchSize ?? 50, 100);
    const maxEnqueue = opts.max ?? 10_000;
    let cursor: string | undefined;
    let queued = 0;
    let scanned = 0;
    let missing = 0;

    for (;;) {
      const drizzle = mediaQueueDrizzleScans(this.database, this.flags);
      const batch = drizzle
        ? await drizzle.repository.readyImagePage(
            drizzle.tenantId,
            cursor,
            batchSize,
          )
        : await this.prisma.media.findMany({
            where: {
              processingStatus: 'READY',
              mimeType: { startsWith: 'image/' },
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: batchSize,
            orderBy: { id: 'asc' },
            select: { id: true, derivativeManifest: true },
          });
      if (batch.length === 0) break;
      scanned += batch.length;
      cursor = batch[batch.length - 1].id;

      // Whole-page manifest classification (Rust behind
      // MEDIA_COMPUTE_RUST=1, JS predicates otherwise — same verdicts).
      const classes = await classifyManifests(
        batch.map((media) => media.derivativeManifest),
      );
      for (const [index, media] of batch.entries()) {
        if (!classes[index].missingAvif) continue;
        missing++;
        if (!opts.dryRun && queued < maxEnqueue) {
          await this.schedule(media.id, { priority: 100 });
          queued++;
        }
      }
      if (!opts.dryRun && queued >= maxEnqueue) break;
    }

    this.logger.log(
      `AVIF backfill: scanned=${scanned} missing=${missing} queued=${queued} dryRun=${!!opts.dryRun}`,
    );
    return { queued, scanned, missing };
  }

  /**
   * Queue derivative generation for READY image media with NO usable
   * derivative manifest at all (null or empty). These are legacy rows
   * that predate the derivative pipeline (or were cloned without their
   * manifest): the storefront resolver finds no manifest for them and
   * serves the raw original file, however large. backfillAvif
   * deliberately skips them (it only upgrades WebP manifests), and
   * backfill() only covers UPLOADED rows, so without this pass they
   * would stay originals forever. The 'process' job regenerates the
   * full WebP set + AVIF siblings + blur, so the pass is idempotent
   * and safe to re-run.
   */
  async backfillMissingDerivatives(
    opts: { batchSize?: number; max?: number; dryRun?: boolean } = {},
  ): Promise<{ queued: number; scanned: number; missing: number }> {
    const batchSize = Math.min(opts.batchSize ?? 50, 100);
    const maxEnqueue = opts.max ?? 10_000;
    let cursor: string | undefined;
    let queued = 0;
    let scanned = 0;
    let missing = 0;

    for (;;) {
      const drizzle = mediaQueueDrizzleScans(this.database, this.flags);
      const batch = drizzle
        ? await drizzle.repository.readyImagePage(
            drizzle.tenantId,
            cursor,
            batchSize,
          )
        : await this.prisma.media.findMany({
            where: {
              processingStatus: 'READY',
              mimeType: { startsWith: 'image/' },
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: batchSize,
            orderBy: { id: 'asc' },
            select: { id: true, derivativeManifest: true },
          });
      if (batch.length === 0) break;
      scanned += batch.length;
      cursor = batch[batch.length - 1].id;

      const classes = await classifyManifests(
        batch.map((media) => media.derivativeManifest),
      );
      for (const [index, media] of batch.entries()) {
        if (classes[index].hasUsableDerivative) continue;
        missing++;
        if (!opts.dryRun && queued < maxEnqueue) {
          await this.schedule(media.id, { priority: 100 });
          queued++;
        }
      }
      if (!opts.dryRun && queued >= maxEnqueue) break;
    }

    this.logger.log(
      `Missing-derivatives backfill: scanned=${scanned} missing=${missing} queued=${queued} dryRun=${!!opts.dryRun}`,
    );
    return { queued, scanned, missing };
  }
}
