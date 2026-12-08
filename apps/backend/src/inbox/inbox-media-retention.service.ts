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
  inboxMediaCutoff,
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
 * - Idempotent: each batch is ONE UPDATE whose predicate re-applies
 *   the full expiry condition (tenant + createdAt cutoff +
 *   `mediaStatus != EXPIRED` + expirable attachment), so a double run
 *   — or a row a concurrent run already handled — matches nothing.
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
   * Expire one tenant's attachments older than `days`, one UPDATE per
   * id-ascending cursor batch of INBOX_MEDIA_RETENTION_BATCH_SIZE
   * (Chunk 4 item 5: this used to read 500-row pages and issue one
   * updateMany per expired row — up to 500 sequential round-trips per
   * page). Returns the expired count. No retention client is needed
   * here: `days` is already resolved.
   *
   * The SQL mirrors hasExpirableAttachment/stripAttachment exactly:
   * - expirable = `metadata.attachment` is a JSON object whose `url`
   *   is a string (jsonb_typeof, not merely `-> 'attachment' IS NOT
   *   NULL`, which would also match attachment:null / {kind} without
   *   a url / a bare string — rows the old code never expired);
   * - `metadata - 'attachment'` strips only that key, and the CASE
   *   stores SQL NULL when nothing remains, matching
   *   stripAttachment's null-instead-of-{} column convention (raw SQL
   *   NULL is a real DB NULL, no Prisma Json-null sentinel involved);
   * - `updatedAt` is set explicitly because raw SQL bypasses Prisma's
   *   @updatedAt, which the old updateMany applied.
   *
   * Tenant scoping is explicit (`tenant_id`, the real column name —
   * ci-guards raw-sql-tenant-column) AND rides on RLS: this runs on
   * the tenant-scoped PrismaService inside runPerTenant's tenant
   * context, so a mismatched tenantId argument intersects to zero
   * rows instead of expiring another tenant's messages.
   *
   * Timestamps: `createdAt`/`mediaExpiredAt`/`updatedAt` are
   * timestamp-without-time-zone holding UTC wall time (Prisma
   * convention). Cutoff/now are bound as ISO strings and pinned with
   * `::timestamptz AT TIME ZONE 'UTC'`, yielding the naive UTC wall
   * time regardless of the session TimeZone — the same instant the
   * old Prisma `createdAt: { lt: cutoff }` comparison used.
   *
   * The full predicate is repeated on the outer UPDATE (not only in
   * the LIMIT subquery) so a row changed by a concurrent run between
   * subquery snapshot and row lock is re-checked and skipped.
   * RETURNING id gives both the batch count and the next cursor.
   */
  async expireForTenant(
    tenantId: string,
    days: number = DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
    now = new Date(),
  ): Promise<number> {
    const cutoff = inboxMediaCutoff(days, now);
    let total = 0;
    let cursor = '';
    while (true) {
      const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "InboxMessage"
         SET metadata = CASE
               WHEN (metadata - 'attachment') = '{}'::jsonb THEN NULL
               ELSE metadata - 'attachment'
             END,
             "mediaStatus" = 'EXPIRED',
             "mediaExpiredAt" = ($3::timestamptz AT TIME ZONE 'UTC'),
             "updatedAt" = ($3::timestamptz AT TIME ZONE 'UTC')
         WHERE tenant_id = $1::uuid
           AND "createdAt" < ($2::timestamptz AT TIME ZONE 'UTC')
           AND "mediaStatus" <> 'EXPIRED'
           AND jsonb_typeof(metadata -> 'attachment') = 'object'
           AND jsonb_typeof(metadata -> 'attachment' -> 'url') = 'string'
           AND id IN (
             SELECT id FROM "InboxMessage"
             WHERE tenant_id = $1::uuid
               AND "createdAt" < ($2::timestamptz AT TIME ZONE 'UTC')
               AND "mediaStatus" <> 'EXPIRED'
               AND jsonb_typeof(metadata -> 'attachment') = 'object'
               AND jsonb_typeof(metadata -> 'attachment' -> 'url') = 'string'
               AND id > $4
             ORDER BY id ASC
             LIMIT $5
           )
         RETURNING id`,
        tenantId,
        cutoff.toISOString(),
        now.toISOString(),
        cursor,
        INBOX_MEDIA_RETENTION_BATCH_SIZE,
      );
      total += rows.length;
      // Stop only on an empty batch: a short batch can also mean a
      // concurrent run expired part of the subquery range, with more
      // rows still beyond the cursor. The cursor strictly increases
      // on every non-empty batch, so this terminates; the cost is one
      // extra empty UPDATE per tenant per sweep.
      if (rows.length === 0) break;
      // RETURNING order is not guaranteed; the cursor is the max id.
      cursor = rows.reduce((max, row) => (row.id > max ? row.id : max), cursor);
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
