import {
  Inject,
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
  ChatMediaCandidate,
  DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
  INBOX_MEDIA_DELETE_MAX_EXAMINED_PER_SWEEP,
  INBOX_MEDIA_DELETE_MAX_PER_SWEEP,
  INBOX_MEDIA_DELETE_PAGE_SIZE,
  INBOX_MEDIA_RETENTION_BATCH_SIZE,
  MEDIA_CANDIDATE_SQL,
  MEDIA_REFERENCED_SQL,
  inboxMediaCutoff,
  isChatOriginMedia,
  mediaKeyBelongsToTenant,
} from './inbox-media-retention';
import { PlatformRetentionClient } from './platform-retention.client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import {
  InboxResidueDrizzleRepository,
  inboxMediaRetentionFor,
} from './inbox-residue-drizzle.repository';
import { StorageService } from '../storage/storage.service';
import { storageKeyFromUrl } from '../storage/storage-keys';

/** Cadence of the scheduled sweep (matches the tracking retention sweep). */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface InboxMediaRetentionSummary {
  tenantsProcessed: number;
  tenantsSkipped: number;
  messagesExpired: number;
  /** Chat-origin Media rows (+ objects) deleted as unreferenced. */
  mediaDeleted: number;
  /** Candidates examined but kept (referenced or ineligible). */
  mediaRetained: number;
  /** Candidates whose deletion failed; row kept for next-sweep retry. */
  mediaDeleteFailed: number;
  errors: string[];
}

export interface InboxMediaRetentionTenantResult {
  messagesExpired: number;
  mediaDeleted: number;
  mediaRetained: number;
  mediaDeleteFailed: number;
}

/** Bounded parallelism for storage deletes within one tenant sweep. */
const MEDIA_DELETE_CONCURRENCY = 5;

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
 * - Storage lifecycle: after expiring messages, chat-origin Media
 *   rows past retention are deleted (derivatives + object + row)
 *   only when the authoritative reference check
 *   (MEDIA_REFERENCED_SQL) proves zero holders — other messages,
 *   MediaAttachment catalogue links, clone rows sharing the object,
 *   catalog snapshots and every URL-only holder. Candidates are
 *   rediscovered from the Media table each sweep, so rows leaked by
 *   past sweeps, crash-interrupted deletions and storage failures
 *   are all retried the same way. Deletion order is objects first,
 *   row last: a failure leaves the row discoverable for retry,
 *   whereas row-first would orphan the object with nothing pointing
 *   at it. (The row briefly pointing at a deleted object is safe:
 *   its attachment is already expired / unreferenced, and readers
 *   stamp a missing Media row as the 'expired' placeholder.)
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
  private readonly drizzleResidueRepo?: InboxResidueDrizzleRepository;
  private readonly enabled: boolean;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional()
    private readonly retentionClient?: PlatformRetentionClient,
    // Optional so contexts that instantiate this service without the
    // storage provider still boot; without it the sweep expires
    // messages but deletes no Media rows (fail-closed, logged).
    // InboxModule registers StorageService, so production has it.
    @Optional()
    private readonly storage?: StorageService,
    // Packet36-B dual-path (appended, fail-to-Prisma):
    // 'inbox.media-retention' legs in
    // inbox-residue-drizzle.repository.ts. InboxModule
    // imports DatabaseModule + ClosureFlagsModule.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleResidueRepo = database
      ? new InboxResidueDrizzleRepository(database)
      : undefined;
    this.enabled =
      String(
        config.get<string>('INBOX_MEDIA_RETENTION_ENABLED') ?? 'true',
      ).toLowerCase() !== 'false';
  }

  private drizzleRetention(tenantId: string) {
    return inboxMediaRetentionFor(
      this.drizzleResidueRepo,
      this.flags,
      tenantId,
    );
  }

  /** Run one sweep across every ACTIVE tenant. `now` is injectable for tests. */
  async runCleanup(now = new Date()): Promise<InboxMediaRetentionSummary> {
    if (!this.enabled) {
      this.logger.warn('Inbox media retention skipped: INBOX_MEDIA_RETENTION_ENABLED=false');
      return {
        tenantsProcessed: 0,
        tenantsSkipped: 0,
        messagesExpired: 0,
        mediaDeleted: 0,
        mediaRetained: 0,
        mediaDeleteFailed: 0,
        errors: [],
      };
    }
    const started = Date.now();
    const summary: InboxMediaRetentionSummary = {
      tenantsProcessed: 0,
      tenantsSkipped: 0,
      messagesExpired: 0,
      mediaDeleted: 0,
      mediaRetained: 0,
      mediaDeleteFailed: 0,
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
        const result = await this.expireForTenantDetailed(
          tenant.id,
          days,
          now,
        );
        summary.tenantsProcessed += 1;
        summary.messagesExpired += result.messagesExpired;
        summary.mediaDeleted += result.mediaDeleted;
        summary.mediaRetained += result.mediaRetained;
        summary.mediaDeleteFailed += result.mediaDeleteFailed;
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
    const result = await this.expireForTenantDetailed(tenantId, days, now);
    return result.messagesExpired;
  }

  /** expireForTenant plus the media-deletion counts for the summary. */
  async expireForTenantDetailed(
    tenantId: string,
    days: number = DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
    now = new Date(),
  ): Promise<InboxMediaRetentionTenantResult> {
    const cutoff = inboxMediaCutoff(days, now);
    let total = 0;
    let cursor = '';
    const retention = this.drizzleRetention(tenantId);
    while (true) {
      const rows = retention
        ? await retention.repository.expireMediaBatch(
            retention.tenantId,
            cutoff.toISOString(),
            now.toISOString(),
            cursor,
            INBOX_MEDIA_RETENTION_BATCH_SIZE,
          )
        : await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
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
    const media = await this.deleteExpiredMedia(tenantId, cutoff);
    return { messagesExpired: total, ...media };
  }

  /**
   * Delete chat-origin Media rows past the cutoff that have zero
   * remaining references. Bounded per sweep (see
   * INBOX_MEDIA_DELETE_*): pages of candidates are examined oldest
   * first, paging past referenced rows; the remainder is
   * rediscovered next sweep. Every failure is fail-closed — the row
   * is kept and retried — and never aborts the tenant's sweep.
   */
  private async deleteExpiredMedia(
    tenantId: string,
    cutoff: Date,
  ): Promise<Omit<InboxMediaRetentionTenantResult, 'messagesExpired'>> {
    const counts = { mediaDeleted: 0, mediaRetained: 0, mediaDeleteFailed: 0 };
    if (!this.storage) {
      this.logger.warn(
        `Inbox media retention: no StorageService for tenant ${tenantId}; ` +
          'messages expired but Media rows retained (fail-closed)',
      );
      return counts;
    }
    const r2Base = await this.r2PublicBase(tenantId);
    let examined = 0;
    let cursorCreatedAt = '1970-01-01T00:00:00.000Z';
    let cursorId = '';
    while (
      examined < INBOX_MEDIA_DELETE_MAX_EXAMINED_PER_SWEEP &&
      counts.mediaDeleted + counts.mediaDeleteFailed <
        INBOX_MEDIA_DELETE_MAX_PER_SWEEP
    ) {
      const pageSize = Math.min(
        INBOX_MEDIA_DELETE_PAGE_SIZE,
        INBOX_MEDIA_DELETE_MAX_EXAMINED_PER_SWEEP - examined,
      );
      let page: ChatMediaCandidate[];
      try {
        const retention = this.drizzleRetention(tenantId);
        page = retention
          ? await retention.repository.mediaCandidatePage(
              retention.tenantId,
              cutoff.toISOString(),
              cursorCreatedAt,
              cursorId,
              pageSize,
            )
          : await this.prisma.$queryRawUnsafe<ChatMediaCandidate[]>(
              MEDIA_CANDIDATE_SQL,
              tenantId,
              cutoff.toISOString(),
              cursorCreatedAt,
              cursorId,
              pageSize,
            );
      } catch (err) {
        // Uncertain candidate set: delete nothing this sweep.
        this.logger.warn(
          `Inbox media retention: candidate query failed for tenant ${tenantId}, ` +
            `media deletion skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
        counts.mediaDeleteFailed += 1;
        break;
      }
      if (page.length === 0) break;
      examined += page.length;
      const last = page[page.length - 1];
      // createdAt is naive-UTC text; pin it as UTC for the cursor bind.
      cursorCreatedAt = `${String(last.createdAt).replace(' ', 'T')}Z`;
      cursorId = last.id;

      // Defense in depth: re-validate provenance, tenant key and age
      // in JS — a row the SQL should not have returned is retained.
      const eligible = page.filter((row) => {
        const createdMs = Date.parse(
          `${String(row.createdAt).replace(' ', 'T')}Z`,
        );
        const ok =
          !!row.id &&
          !!row.url &&
          !!row.filename &&
          isChatOriginMedia(row) &&
          mediaKeyBelongsToTenant(row.filename, tenantId) &&
          Number.isFinite(createdMs) &&
          createdMs < cutoff.getTime();
        if (!ok) counts.mediaRetained += 1;
        return ok;
      });
      if (eligible.length === 0) continue;

      let referenced: Set<string>;
      try {
        const retention = this.drizzleRetention(tenantId);
        const rows = retention
          ? await retention.repository.mediaReferencedIds(
              retention.tenantId,
              eligible.map((row) => row.id),
              eligible.map((row) => row.url),
              eligible.map((row) => row.filename),
            )
          : await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
              MEDIA_REFERENCED_SQL,
              tenantId,
              eligible.map((row) => row.id),
              eligible.map((row) => row.url),
              eligible.map((row) => row.filename),
            );
        referenced = new Set(rows.map((row) => row.id));
      } catch (err) {
        // Uncertain reference state: keep every candidate in the page.
        this.logger.warn(
          `Inbox media retention: reference check failed for tenant ${tenantId}, ` +
            `retaining ${eligible.length} candidate(s): ${
              err instanceof Error ? err.message : String(err)
            }`,
        );
        counts.mediaRetained += eligible.length;
        counts.mediaDeleteFailed += 1;
        break;
      }

      const deletable = eligible.filter((row) => {
        if (referenced.has(row.id)) {
          counts.mediaRetained += 1;
          return false;
        }
        return true;
      });
      const budget =
        INBOX_MEDIA_DELETE_MAX_PER_SWEEP -
        (counts.mediaDeleted + counts.mediaDeleteFailed);
      const batch = deletable.slice(0, Math.max(budget, 0));
      counts.mediaRetained += deletable.length - batch.length;

      // Bounded-concurrency deletes; each candidate is independent
      // and idempotent (storage delete tolerates a missing object,
      // row delete is tenant-scoped deleteMany).
      let next = 0;
      const workers = Array.from(
        { length: Math.min(MEDIA_DELETE_CONCURRENCY, batch.length) },
        async () => {
          while (next < batch.length) {
            const row = batch[next++];
            try {
              await this.deleteMediaRowAndObjects(tenantId, row, r2Base);
              counts.mediaDeleted += 1;
            } catch (err) {
              counts.mediaDeleteFailed += 1;
              this.logger.warn(
                `Inbox media retention: deleting media ${row.id} for tenant ${tenantId} ` +
                  `failed, row retained for retry: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
              );
            }
          }
        },
      );
      await Promise.all(workers);
      if (page.length < pageSize) break;
    }
    if (counts.mediaDeleted > 0 || counts.mediaDeleteFailed > 0) {
      this.logger.log(
        `Inbox media retention: media deleted=${counts.mediaDeleted} ` +
          `retained=${counts.mediaRetained} failed=${counts.mediaDeleteFailed} ` +
          `for tenant ${tenantId}`,
      );
    }
    return counts;
  }

  /**
   * Delete one Media row's derivative objects, original object, then
   * the row itself — in that order, so any failure leaves the row
   * discoverable for the next sweep (storage deletes are idempotent:
   * S3 DeleteObject and local ENOENT both succeed on a missing
   * object). Throws on the first failure; the caller retains+counts.
   * Derivative keys come from the manifest URLs via the shared
   * parser (same as MediaQueueService.deleteDerivatives, except
   * failures propagate instead of being swallowed). A manifest entry
   * that does not resolve to a storage key (data:/foreign URL) holds
   * no object of ours and is skipped, matching deleteDerivatives.
   */
  private async deleteMediaRowAndObjects(
    tenantId: string,
    row: ChatMediaCandidate,
    r2Base: string | null,
  ): Promise<void> {
    const storage = this.storage;
    if (!storage) throw new Error('StorageService unavailable');
    const derivativeKeys = new Set<string>();
    const manifest = row.derivativeManifest;
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
      for (const value of Object.values(manifest)) {
        if (typeof value !== 'string' || !value) continue;
        const found = storageKeyFromUrl(value, { r2PublicUrl: r2Base });
        if (found) derivativeKeys.add(found.key);
      }
    }
    if (row.blurUrl && !row.blurUrl.startsWith('data:')) {
      const found = storageKeyFromUrl(row.blurUrl, { r2PublicUrl: r2Base });
      if (found) derivativeKeys.add(found.key);
    }
    // Never delete another tenant's object via a stray manifest entry.
    for (const key of derivativeKeys) {
      const keyTenant =
        /^(?:tenants|t)\/([0-9a-f-]{36})\//i.exec(key)?.[1];
      if (keyTenant && keyTenant.toLowerCase() !== tenantId.toLowerCase()) {
        throw new Error(
          `derivative key belongs to another tenant, retaining media ${row.id}`,
        );
      }
    }
    for (const key of derivativeKeys) {
      if (key !== row.filename) await storage.delete(key);
    }
    await storage.delete(row.filename);
    const retention = this.drizzleRetention(tenantId);
    if (retention) {
      await retention.repository.deleteMediaRow(retention.tenantId, row.id);
    } else {
      await this.prisma.media.deleteMany({
        where: { id: row.id, tenantId },
      });
    }
  }

  /** Legacy R2 public base for parsing old derivative manifest URLs. */
  private async r2PublicBase(tenantId: string): Promise<string | null> {
    try {
      const retention = this.drizzleRetention(tenantId);
      const value = retention
        ? await retention.repository.r2PublicBaseValue(retention.tenantId)
        : (
            await this.prisma.systemSetting.findFirst({
              where: { key: 'storage_r2_public_url' },
            })
          )?.value;
      if (value) return value.replace(/\/$/, '') + '/';
    } catch {
      // Parse aid only; /api/files and /uploads manifest URLs resolve
      // without it. A lookup failure must not block deletion.
    }
    return null;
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
