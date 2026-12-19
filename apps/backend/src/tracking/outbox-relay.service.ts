import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { schedulersEnabled } from '../common/worker-mode';
import { TrackingSettingsService } from './tracking-settings.service';
import { runPerTenant, tenantJobPayload } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { trackingDrizzleOutboxRelay } from './outbox-relay-drizzle.repository';

/** A row claimed by the raw SQL UPDATE ... RETURNING. */
export interface ClaimedOutboxRow {
  id: string;
  snapshotId: string;
  attemptCount: number;
}

/** Settings key (system_setting) / env fallback for the relay on/off switch. */
export const RELAY_ENABLED_SETTING_KEY = 'tracking_relay_enabled';
export const RELAY_ENABLED_ENV_KEY = 'TRACKING_RELAY_ENABLED';

/** Interval between poll ticks when started. */
const POLL_INTERVAL_MS = 1000;

/**
 * Outbox retry backoff schedule (design §7.2): 1m -> 10m -> 1h -> 6h -> 24h.
 * Index 0 applies to the 1st retry (attempt 1); attempts past the 5th are capped
 * at 24h (the dispatcher DEADs the outbox once it exceeds MAX_OUTBOX_ATTEMPTS=5).
 */
export const RETRY_BACKOFF_MS = [
  1 * 60_000,
  10 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
];

/**
 * Backoff delay in ms for the given 1-based attempt number: the 1st retry is 1m,
 * the 2nd 10m, the 3rd 1h, the 4th 6h, the 5th and every later attempt 24h.
 */
export function getRetryBackoffMs(attempt: number): number {
  const idx = Math.min(Math.max(attempt - 1, 0), RETRY_BACKOFF_MS.length - 1);
  return RETRY_BACKOFF_MS[idx];
}

/**
 * Outbox relay: claims due PENDING outbox rows (raw SQL, SKIP LOCKED, one
 * consumer-safe claim per poll) and enqueues one BullMQ `tracking` job per row.
 *
 * On an enqueue failure the row's lock is released (back to PENDING with
 * lockedAt/lockedBy cleared) so the next poll (or another relay instance) can
 * pick it up — the row is counted as not-enqueued. The release also increments
 * attemptCount and pushes nextAttemptAt onto the 1m/10m/1h/6h/24h backoff
 * schedule, so a persistent queue outage backs off instead of hot-polling the
 * row every second.
 *
 * start()/stop() drive the poll loop; the loop only runs when the
 * `tracking_relay_enabled` setting/env is exactly 'true'.
 */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue('tracking') private readonly trackingQueue: Queue,
    private readonly settings: TrackingSettingsService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  /**
   * Claim up to `batchSize` due outbox rows and enqueue one tracking job each.
   * Returns the number of rows successfully enqueued (rows whose enqueue threw
   * are un-claimed and not counted).
   *
   * The claim uses a single parameterized UPDATE ... WHERE id IN (SELECT ...
   * LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING — concurrent relay instances
   * never double-claim a row, and no raw strings are interpolated into SQL.
   */
  async poll(batchSize = 50, instanceId = 'relay-1'): Promise<number> {
    let enqueued = 0;

    // Audit A: check the relay flag ONCE per sweep, not once per
    // tenant (runPerTenant is sequential; at thousands of tenants a
    // per-tenant settings read + claim query makes one sweep take
    // minutes and starves tenants at the end of the list).
    if (!(await this.isRelayEnabled())) return enqueued;
    await runPerTenant(this.tenantRegistry, async () => {

      let claimed: ClaimedOutboxRow[];
      try {
        const dual = trackingDrizzleOutboxRelay(this.database, this.flags);
        claimed = dual
          ? await dual.repository.claim(dual.tenantId, batchSize, instanceId)
          : await this.prisma.$queryRaw<ClaimedOutboxRow[]>(Prisma.sql`
          UPDATE "TrackingOutbox" SET status='CLAIMED', "lockedAt"=now(), "lockedBy"=${instanceId}
          WHERE id IN (
            SELECT id FROM "TrackingOutbox"
            WHERE status='PENDING' AND "nextAttemptAt"<=now() AND "lockedAt" IS NULL
            ORDER BY priority DESC, "nextAttemptAt" ASC
            LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
          )
          RETURNING id, "snapshotId", "attemptCount"
        `);
      } catch (err) {
        this.logger.error(`Outbox claim failed: ${err}`);
        return;
      }

      // Audit A: enqueue claimed rows concurrently (bounded by the
      // claim batch size) instead of one awaited Redis add per row.
      await Promise.all(
        (claimed ?? []).map(async (row) => {
        try {
          await this.trackingQueue.add(
            'send',
            tenantJobPayload({
              snapshotId: row.snapshotId,
              outboxId: row.id,
              attemptCount: row.attemptCount,
            }),
            {
              jobId: `${row.id}-${row.attemptCount}`,
              removeOnComplete: 100,
              removeOnFail: 1000,
              attempts: 3,
              backoff: { type: 'exponential', delay: 2000 },
            },
          );
          enqueued++;
        } catch (err) {
          this.logger.error(
            `Failed to enqueue outbox ${row.id}; releasing lock: ${err}`,
          );
          await this.releaseLock(row.id);
        }
        }),
      );
    });

    return enqueued;
  }

  /**
   * Start the poll loop. No-op when the relay is disabled or already running.
   * Wired to module bootstrap via onModuleInit(), and testable directly.
   */
  async start(): Promise<void> {
    if (!(await this.isRelayEnabled())) {
      this.logger.warn(`${RELAY_ENABLED_SETTING_KEY} is not 'true'; relay not started`);
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Audit A: never overlap sweeps — a sweep slower than the 1s
      // interval (thousands of tenants) otherwise stacks concurrent
      // full-tenant sweeps. SKIP LOCKED kept claims safe, but the
      // stacked sweeps multiply DB/Redis load exactly when behind.
      if (this.polling) return;
      this.polling = true;
      void this.poll()
        .catch((err) =>
          this.logger.error(`Relay poll iteration failed: ${err}`),
        )
        .finally(() => {
          this.polling = false;
        });
    }, POLL_INTERVAL_MS);
    this.logger.log(`Outbox relay started (poll every ${POLL_INTERVAL_MS}ms)`);
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Module bootstrap: start the poll loop when the relay is enabled. `start()`
   * gates on the `tracking_relay_enabled` setting/env itself, so this is a safe
   * no-op when the pipeline is switched off — a single TrackingModule instance
   * means exactly one relay timer per app.
   */
  async onModuleInit(): Promise<void> {
    // Worker split (WORKER_MODE): the relay poll loop is scheduler work —
    // the api process owns it. In `worker` mode this process only consumes
    // jobs. (The loop itself is claim-safe, so this is about single
    // ownership, not correctness; start() stays directly callable.)
    if (!schedulersEnabled()) {
      this.logger.log(
        'Outbox relay not started (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    // Settings read has no tenant context at boot and now fails
    // closed in production; never crash-loop the api for it
    // (2026-12-20 staging).
    await this.start().catch((err) =>
      this.logger.error(
        `Outbox relay boot start skipped: ${err instanceof Error ? err.message : err}`,
      ),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  private async isRelayEnabled(): Promise<boolean> {
    return (
      (await this.settings.get(
        RELAY_ENABLED_SETTING_KEY,
        RELAY_ENABLED_ENV_KEY,
      )) === 'true'
    );
  }

  /**
   * Release a relay-claimed outbox after an enqueue failure: the row returns to
   * PENDING with lockedAt/lockedBy cleared so the next poll can claim it again.
   * attemptCount is incremented and nextAttemptAt is pushed to the next backoff
   * step (1m/10m/1h/6h/24h) so a persistent queue outage backs off instead of
   * re-polling the row every second.
   */
  private async releaseLock(id: string): Promise<void> {
    try {
      const dual = trackingDrizzleOutboxRelay(this.database, this.flags);
      if (dual) {
        await dual.repository.releaseLock(dual.tenantId, id, (nextAttempt) =>
          new Date(Date.now() + getRetryBackoffMs(nextAttempt)),
        );
        return;
      }
      const row = await this.prisma.trackingOutbox.findFirst({
        where: { id },
        select: { attemptCount: true },
      });
      if (!row) return;
      const nextAttempt = row.attemptCount + 1;
      await this.prisma.trackingOutbox.update({
        where: { id },
        data: {
          status: 'PENDING',
          attemptCount: nextAttempt,
          nextAttemptAt: new Date(Date.now() + getRetryBackoffMs(nextAttempt)),
          lockedAt: null,
          lockedBy: null,
        },
      });
    } catch (err) {
      this.logger.error(`Failed to release lock for outbox ${id}: ${err}`);
    }
  }
}
