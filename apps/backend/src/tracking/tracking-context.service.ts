import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { mergeContext, ContextInput, StoredIdentifiers } from './context-merge';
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
      if (dw) {
        const sanitizedInput: ContextInput = {
          ...input,
          url: sanitizeTrackingUrl(input.url),
          referrer: sanitizeTrackingUrl(input.referrer),
        };
        await dw.repository.upsertContext(dw.tenantId, ctxId, sanitizedInput, ip, userAgent);
        return;
      }
      await this.prisma.$transaction(async (tx) => {
        // Serialize per ctxId: row-lock the current row (FOR UPDATE) so a second
        // concurrent same-ctxId write blocks until the first commits, then merge
        // and upsert — no lost updates. Parameterized so ctxId can't inject SQL.
        const rows = await tx.$queryRaw<any[]>(
          Prisma.sql`SELECT * FROM "TrackingContext" WHERE "ctxId" = ${ctxId} FOR UPDATE`,
        );
        const row = rows[0] ?? null;

        // Convert row to appropriate format for mergeContext
        const existing = row
          ? {
              identifiers: (row.identifiers ?? {}) as unknown as StoredIdentifiers,
              url: row.url || undefined,
              referrer: row.referrer || undefined,
            }
          : null;

        // Privacy P0: sensitive query params (view tokens, keys) never enter
        // the long-term context store or provider payloads. Sanitization is
        // the single server-side choke point — every context writer
        // (context endpoint, mirror fold) passes through upsertContext.
        const sanitizedInput: ContextInput = {
          ...input,
          url: sanitizeTrackingUrl(input.url),
          referrer: sanitizeTrackingUrl(input.referrer),
        };

        const merged = mergeContext(existing, sanitizedInput);

        const identifiers = merged.identifiers as unknown as Prisma.InputJsonValue;
        // IP/UA refresh: a valid new value replaces a stale one, but an
        // empty/missing value never clobbers a stored valid one (Prisma
        // `undefined` leaves the column untouched).
        const freshIp = ip?.trim() ? ip : undefined;
        const freshUa = userAgent?.trim() ? userAgent : undefined;
        await tx.trackingContext.upsert({
          where: { ctxId },
          create: {
            ctxId,
            externalId: crypto.randomUUID(), // server-generated, stable per journey
            ip,
            userAgent,
            url: merged.url ?? undefined,
            referrer: merged.referrer ?? undefined,
            identifiers,
          },
          update: {
            url: merged.url ?? undefined,
            referrer: merged.referrer ?? undefined,
            identifiers,
            ...(freshIp !== undefined ? { ip: freshIp } : {}),
            ...(freshUa !== undefined ? { userAgent: freshUa } : {}),
          },
        });
      });
    } catch (err) {
      this.logger.warn(`Failed to upsert tracking context ${ctxId}: ${err}`);
    }
  }

  async getByCtxId(ctxId: string) {
    const drizzle = selectTrackingReads(this.flags, this.drizzleReads);
    return drizzle
      ? drizzle.repository.contextByCtxId(drizzle.tenantId, ctxId)
      : this.prisma.trackingContext.findFirst({ where: { ctxId } });
  }
}