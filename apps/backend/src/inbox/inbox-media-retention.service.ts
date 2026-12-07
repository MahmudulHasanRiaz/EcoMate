import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { schedulersEnabled } from '../common/worker-mode';
import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import {
  DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
  INBOX_MEDIA_RETENTION_BATCH_SIZE,
  hasExpirableAttachment,
  inboxMediaCutoff,
  stripAttachment,
} from './inbox-media-retention';
import { PlatformRetentionClient } from './platform-retention.client';

/** Cadence of the scheduled sweep (matches the tracking retention sweep). */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface InboxMediaRetentionSummary {
  tenantsProcessed: number;
  tenantsSkipped: number;
  messagesExpired: number;
  errors: string[];
}

/**
 * Inbox media retention cleanup (Slice 3, 2026-12-07) — the scheduled,
 * batched, tenant-scoped job that expires inbox media/file content:
 *
 * - One sweep per ACTIVE tenant (runPerTenant, same substrate as the
 *   tracking retention sweep). Retention resolves per tenant through
 *   platform-api (tenant override > plan > 30-day default); a tenant
 *   whose retention cannot be resolved is SKIPPED (fail-closed) and
 *   retried on the next tick — never expired on a guessed default.
 * - Only `metadata.attachment` is removed. The message row stays, its
 *   text `body`, quotes, catalogs and delivery `status` are untouched;
 *   expiry is recorded as `mediaStatus: 'EXPIRED'` + `mediaExpiredAt`.
 * - Idempotent: the read selects `mediaStatus != EXPIRED` rows with an
 *   attachment, and every write re-applies the full predicate
 *   (id + mediaStatus + createdAt cutoff), so a double run — or a row
 *   that changed between read and write — is a no-op (updateMany
 *   returns count 0 for an already-handled row).
 * - `INBOX_MEDIA_RETENTION_ENABLED=false` disables the whole sweep
 *   (default: enabled). `OnModuleInit` runs one sweep at boot, then
 *   every 6h; in `WORKER_MODE=worker` the api process owns scheduling
 *   (same rule as RetentionCleanupService).
 */
@Injectable()
export class InboxMediaRetentionService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(InboxMediaRetentionService.name);
  private readonly enabled: boolean;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional()
    private readonly retentionClient?: PlatformRetentionClient,
  ) {
    this.enabled =
      String(
        config.get<string>('INBOX_MEDIA_RETENTION_ENABLED') ?? 'true',
      ).toLowerCase() !== 'false';
  }

  /** Run one sweep across every ACTIVE tenant. `now` is injectable for tests. */
  async runCleanup(now = new Date()): Promise<InboxMediaRetentionSummary> {
    if (!this.enabled) {
      this.logger.warn('Inbox media retention skipped: INBOX_MEDIA_RETENTION_ENABLED=false');
      return { tenantsProcessed: 0, tenantsSkipped: 0, messagesExpired: 0, errors: [] };
    }
    const started = Date.now();
    const summary: InboxMediaRetentionSummary = {
      tenantsProcessed: 0,
      tenantsSkipped: 0,
      messagesExpired: 0,
      errors: [],
    };
    await runPerTenant(
      this.tenantRegistry,
      async (tenant) => {
        const resolved = await this.retentionClient
          ?.getRetentionDays(tenant.id)
          .catch((err) => {
            this.logger.warn(
              `Media retention resolution failed for tenant ${tenant.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            return null;
          });
        const days = resolved?.days ?? null;
        if (days === null) {
          summary.tenantsSkipped += 1;
          summary.errors.push(
            `tenant ${tenant.id}: retention could not be resolved, skipped`,
          );
          return;
        }
        const expired = await this.expireForTenant(tenant.id, days, now);
        summary.tenantsProcessed += 1;
        summary.messagesExpired += expired;
      },
      (tenantId, error) => {
        summary.tenantsSkipped += 1;
        summary.errors.push(
          `tenant ${tenantId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },
    );
    this.logger.log(
      `Inbox media retention finished in ${Date.now() - started}ms: ${JSON.stringify(summary)}`,
    );
    return summary;
  }

  /**
   * Expire one tenant's attachments older than `days`. Reads in
   * id-ascending cursor pages; writes one row at a time because the
   * stripped metadata differs per row. Returns the expired count.
   * No retention client is needed here: `days` is already resolved.
   */
  async expireForTenant(
    tenantId: string,
    days: number = DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
    now = new Date(),
  ): Promise<number> {
    const cutoff = inboxMediaCutoff(days, now);
    let total = 0;
    let cursor: string | undefined;
    while (true) {
      const rows = await this.prisma.inboxMessage.findMany({
        where: {
          createdAt: { lt: cutoff },
          mediaStatus: { not: 'EXPIRED' },
        },
        select: { id: true, metadata: true },
        orderBy: { id: 'asc' },
        take: INBOX_MEDIA_RETENTION_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        if (!hasExpirableAttachment(row.metadata)) continue;
        // updateMany (not update): the re-check predicate needs the
        // full where filter, which update's unique-only where cannot
        // express. count 0 = another run already handled this row.
        const res = await this.prisma.inboxMessage.updateMany({
          where: {
            id: row.id,
            mediaStatus: { not: 'EXPIRED' },
            createdAt: { lt: cutoff },
          },
          data: {
            // `as never`: stripped metadata is plain JSON; the generated
            // client types the Json column as InputJsonValue, which a
            // Record<string, unknown> is not assignable to without a cast
            // (same cast the send path uses for metadata at create time).
            metadata: stripAttachment(row.metadata) as never,
            mediaStatus: 'EXPIRED',
            mediaExpiredAt: now,
          },
        });
        total += res.count;
      }
      if (rows.length < INBOX_MEDIA_RETENTION_BATCH_SIZE) break;
      cursor = rows[rows.length - 1].id;
    }
    if (total > 0) {
      this.logger.log(
        `Inbox media retention: expired ${total} attachment(s) for tenant ${tenantId} (older than ${days}d)`,
      );
    }
    return total;
  }

  /** Start the 6h sweep loop (no-op when disabled or already running). */
  async start(): Promise<void> {
    if (this.timer || !this.enabled) return;
    this.timer = setInterval(() => {
      void this.runCleanup().catch((err) =>
        this.logger.error(`Inbox media retention iteration failed: ${err}`),
      );
    }, RUN_INTERVAL_MS);
    this.logger.log(
      `Inbox media retention started (every ${RUN_INTERVAL_MS}ms)`,
    );
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async onModuleInit(): Promise<void> {
    if (!schedulersEnabled()) {
      this.logger.log(
        'Inbox media retention skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    await this.start();
    if (this.enabled) {
      await this.runCleanup().catch((err) =>
        this.logger.error(`Inbox media retention at boot failed: ${err}`),
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }
}
