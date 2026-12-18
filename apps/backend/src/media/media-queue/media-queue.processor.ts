import { Processor } from '@nestjs/bullmq';
import { Inject, Logger, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  MediaQueueProcessorDrizzleRepository,
  mediaDrizzleQueueProcessor,
} from './media-queue-processor-drizzle.repository';
import { getTenantContext } from '../../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../../database/shadow';
import { Job } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { MediaJob, MediaQueueService } from './media-queue.service';
import { generateDerivatives } from './derivatives';
import { runPerTenant, TenantWorkerHost } from '../../tenancy/tenant-job';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';

const NON_NATIVE_FORMATS = new Set([
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/bmp',
  'image/avif',
]);

@Processor('media')
export class MediaQueueProcessor extends TenantWorkerHost<MediaJob> {
  private readonly logger = new Logger(MediaQueueProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly mediaQueue: MediaQueueService,
    // Plain parameter (not a property): the base class owns the
    // `tenantRegistry` property; `this.tenantRegistry` below resolves to it.
    @Optional()
    tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    // Packet63-G shadow (OFF): load-leg dual-read compare
    // only; MediaQueueModule imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    super(tenantRegistry);
    this.queueProcessorRepo = database
      ? new MediaQueueProcessorDrizzleRepository(database)
      : undefined;
  }
  private readonly queueProcessorRepo?: MediaQueueProcessorDrizzleRepository;

  private async loadSharp() {
    const mod = await import('sharp');
    return mod.default;
  }

  async process(job: Job): Promise<unknown> {
    if (job.name === 'recover') {
      await runPerTenant(this.tenantRegistry, async () => {
        await this.mediaQueue.recoverStuck();
      });
      return;
    }

    // Return the base result: the skip marker ({ skipped: ... }) is the
    // job's returnvalue, and BullMQ only records what process() returns.
    return super.process(job);
  }

  protected async handle(job: Job<MediaJob>): Promise<void> {
    const { mediaId } = job.data;

    const dual = mediaDrizzleQueueProcessor(this.database, this.flags);
    // Packet63-G shadow (OFF): media load dual-read compare
    // only; status writes + derivative generation below are
    // never dual-executed.
    const prismaLeg = () =>
      this.prisma.media.findFirst({
        where: { id: mediaId },
      });
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.queueProcessorRepo;
    const media = dual
      ? await dual.repository.load(dual.tenantId, mediaId)
      : await (shadowReadOrNull(
          this.shadow,
          'media.queue-processor',
          tenantId,
          prismaLeg,
          repo && tenantId ? () => repo.load(tenantId, mediaId) : null,
        ) ?? prismaLeg());

    if (!media) {
      this.logger.warn(`Media ${mediaId} not found, skipping`);
      return;
    }

    if (!media.mimeType.startsWith('image/')) {
      if (dual) {
        await dual.repository.markReadyNoDerivatives(dual.tenantId, mediaId);
      } else {
        await this.prisma.media.update({
          where: { id: mediaId },
          data: { processingStatus: 'READY' },
        });
      }
      return;
    }

    if (dual) {
      await dual.repository.markProcessing(dual.tenantId, mediaId);
    } else {
      await this.prisma.media.update({
        where: { id: mediaId },
        data: { processingStatus: 'PROCESSING', updatedAt: new Date() },
      });
    }

    try {
      const sharp = await this.loadSharp();
      const original = await this.storage.readMediaOriginal(
        media.filename,
        media.url,
      );
      const metadata = await sharp(original).metadata();
      const needsJpegFallback = NON_NATIVE_FORMATS.has(media.mimeType);

      // WebP (unchanged) + additive AVIF siblings + optional JPEG
      // fallback — see derivatives.ts for the manifest contract and the
      // measured AVIF settings. Re-running this job (backfill-avif)
      // regenerates the same storage keys, so it is idempotent.
      const { manifest, blurUrl } = await generateDerivatives({
        sharp: sharp as never,
        original,
        mediaId,
        needsJpegFallback,
        store: (key, buf, contentType) =>
          this.storage.store(key, buf, contentType),
        onAvifError: (size, err) =>
          this.logger.warn(
            `AVIF derivative failed for media ${mediaId} (${size}): ${err.message} — WebP remains available`,
          ),
      });

      if (dual) {
        await dual.repository.markReady(
          dual.tenantId,
          mediaId,
          manifest,
          blurUrl,
        );
      } else {
        await this.prisma.media.update({
          where: { id: mediaId },
          data: {
            processingStatus: 'READY',
            derivativeManifest: manifest,
            blurUrl,
            updatedAt: new Date(),
          },
        });
      }
    } catch (err) {
      const msg = (err as Error).message;
      this.logger.error(`Failed to process media ${mediaId}: ${msg}`);

      // Best-effort status update — if this fails too, log but still rethrow original
      try {
        if (dual) {
          await dual.repository.markFailed(dual.tenantId, mediaId, msg);
        } else {
          await this.prisma.media.update({
            where: { id: mediaId },
            data: {
              processingStatus: 'FAILED',
              processingError: msg,
              updatedAt: new Date(),
            },
          });
        }
      } catch (updateErr) {
        this.logger.error(
          `Failed to persist FAILED status for media ${mediaId}: ${(updateErr as Error).message}`,
        );
      }

      // Rethrow original so BullMQ retries with configured attempts/backoff
      throw err;
    }
  }
}
