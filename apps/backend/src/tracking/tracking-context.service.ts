import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ContextInput } from './context-merge';
import { sanitizeTrackingUrl } from './url-sanitize';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { TrackingDrizzleRepository } from './tracking-drizzle.repository';
import { selectTrackingReads, selectTrackingWrites } from './tracking-drizzle-selection';

@Injectable()
export class TrackingContextService {
  private readonly logger = new Logger(TrackingContextService.name);
  private readonly drizzleReads?: TrackingDrizzleRepository;

  /** Packet11-B: getByCtxId rides 'tracking.reads'; upsert tx stays Prisma. */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new TrackingDrizzleRepository(database)
      : undefined;
  }

  async upsertContext(
    ctxId: string,
    input: ContextInput,
    ip: string,
    userAgent: string,
  ): Promise<void> {
    try {
      const dw = selectTrackingWrites(this.flags, this.drizzleReads);
      {
        const sanitizedInput: ContextInput = {
          ...input,
          url: sanitizeTrackingUrl(input.url),
          referrer: sanitizeTrackingUrl(input.referrer),
        };
        await dw.repository.upsertContext(dw.tenantId, ctxId, sanitizedInput, ip, userAgent);
        return;
      }
    } catch (err) {
      this.logger.warn(`Failed to upsert tracking context ${ctxId}: ${err}`);
    }
  }

  async getByCtxId(ctxId: string) {
    const drizzle = selectTrackingReads(this.flags, this.drizzleReads);
    return (drizzle.repository.contextByCtxId(drizzle.tenantId, ctxId));
  }
}