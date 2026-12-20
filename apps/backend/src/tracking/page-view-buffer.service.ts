import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { getTenantContext } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  TrackingPinnedDrizzleRepository,
  trackingPinned,
} from './tracking-pinned-drizzle.repository';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { TrackingDrizzleRepository } from './tracking-drizzle.repository';
import { selectTrackingWrites } from './tracking-drizzle-selection';

interface PageViewEntry {
  tenantId: string;
  url: string;
  referrer: string | null;
  source: string | null;
  userAgent: string;
  ip: string;
  sessionId: string | null;
  timestamp: Date;
}

@Injectable()
export class PageViewBufferService implements OnModuleDestroy {
  private readonly pinnedRepo?: TrackingPinnedDrizzleRepository;

  /** Pinned legs on parameterized SQL (wave-3 Prisma removal). */
  private pinnedDb(): any {
    return trackingPinned(this.pinnedRepo);
  }

  private readonly logger = new Logger(PageViewBufferService.name);
  private buffer: PageViewEntry[] = [];
  private readonly FLUSH_INTERVAL = 5_000;
  private readonly FLUSH_THRESHOLD = 100;
  // SECURITY (2026-10-25, F20): hard cap. The old buffer was unbounded:
  // a sustained flood (or a DB outage that kept requeueing failed
  // batches) grew process memory without limit. Over-cap entries are
  // dropped oldest-first and counted — losing page-view analytics under
  // flood is acceptable; OOMing the API is not.
  private readonly MAX_BUFFER = 10_000;
  private droppedCount = 0;
  private flushTimer: ReturnType<typeof setInterval>;
  private activeFlush: Promise<void> | null = null;

  /** Entries discarded by the cap (monitoring/tests). */
  getDroppedCount(): number {
    return this.droppedCount;
  }

  private readonly drizzleWrites?: TrackingDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.pinnedRepo = database
      ? new TrackingPinnedDrizzleRepository(database)
      : undefined;
    this.drizzleWrites = database ? new TrackingDrizzleRepository(database) : undefined;
    this.flushTimer = setInterval(() => {
      this.flush().catch((err) => {
        this.logger.error(`Timer flush failed: ${(err as Error).message}`);
      });
    }, this.FLUSH_INTERVAL);
  }

  push(entry: Omit<PageViewEntry, 'tenantId'>) {
    const tenantId =
      getTenantContext()?.tenantId ||
      process.env.DEFAULT_TENANT_ID ||
      (process.env.NODE_ENV === 'test'
        ? '00000000-0000-4000-8000-000000000000'
        : undefined);
    if (!tenantId) {
      throw new Error('Tenant context is required to buffer a page view');
    }
    const tagged: PageViewEntry = { ...entry, tenantId };
    if (this.buffer.length >= this.MAX_BUFFER) {
      this.buffer.shift();
      this.droppedCount++;
      if (this.droppedCount % 1000 === 0) {
        this.logger.warn(
          `Page-view buffer cap hit: ${this.droppedCount} entries dropped (oldest-first)`,
        );
      }
    }
    this.buffer.push(tagged);
    if (this.buffer.length >= this.FLUSH_THRESHOLD) {
      this.flush().catch((err) => {
        this.logger.error(`Threshold flush failed: ${(err as Error).message}`);
      });
    }
  }

  async flush(): Promise<void> {
    if (this.activeFlush) return this.activeFlush;
    if (this.buffer.length === 0) return;

    const promise = this.flushBufferedEntries();
    this.activeFlush = promise;

    try {
      await promise;
    } finally {
      if (this.activeFlush === promise) {
        this.activeFlush = null;
      }
    }
  }

  private async flushBufferedEntries(): Promise<void> {
    // Keep the batch in memory while `public` is being replaced.  Splicing
    // only after the durable restore guard passes also makes the skipped
    // flush lossless; the next timer tick will retry it.
    if (await this.pinnedDb().isRestoreWriteBlocked()) return;
    if (this.buffer.length === 0) return;

    const batch = this.buffer.splice(0);
    const groups = new Map<string, PageViewEntry[]>();
    for (const entry of batch) {
      const group = groups.get(entry.tenantId) ?? [];
      group.push(entry);
      groups.set(entry.tenantId, group);
    }
    const groupList = [...groups.entries()];
    try {
      for (let i = 0; i < groupList.length; i++) {
        const [tenantId, entries] = groupList[i];
        const dw = selectTrackingWrites(this.flags, this.drizzleWrites, tenantId);
        {
          await dw.repository.insertPageViews(
            dw.tenantId,
            entries.map(({ tenantId: _t, ...rest }) => rest),
          );
        }
      }
      this.logger.debug(`Flushed ${batch.length} page views`);
    } catch (err: unknown) {
      const failedIndex = groupList.findIndex(([, entries]) =>
        entries.some((entry) => batch.includes(entry)),
      );
      const requeueSource =
        failedIndex >= 0
          ? groupList.slice(failedIndex).flatMap(([, entries]) => entries)
          : batch;
      // Requeue failed batch at front, preserving original order — but
      // still capped: a batch requeued while new views arrived must not
      // push the buffer past MAX_BUFFER.
      const overflow =
        this.buffer.length + requeueSource.length - this.MAX_BUFFER;
      const requeued = [...requeueSource, ...this.buffer].slice(0, this.MAX_BUFFER);
      if (overflow > 0) {
        this.droppedCount += overflow;
        this.logger.warn(
          `Page-view buffer cap hit on requeue: ${overflow} entries dropped`,
        );
      }
      this.buffer = requeued;
      this.logger.error(
        `Batch insert failed (${requeueSource.length} entries requeued): ${(err as Error).message}`,
      );
      throw err;
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.flushTimer);

    // Await any active flush (rejected batch already requeued)
    if (this.activeFlush) {
      try {
        await this.activeFlush;
      } catch {
        /* entries already requeued */
      }
    }

    // One final bounded drain — no loop
    if (this.buffer.length > 0) {
      try {
        await this.flush();
      } catch {
        this.logger.error(
          `Failed to flush ${this.buffer.length} page views during shutdown — data retained in memory`,
        );
      }
    }
  }
}
