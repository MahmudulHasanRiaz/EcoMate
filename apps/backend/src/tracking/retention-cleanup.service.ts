import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingNormalizer } from './tracking.normalizer';
import { SCHEMA_VERSION } from './tracking.constants';
import { TrackingSnapshotPayload } from './tracking-snapshot.types';
import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { schedulersEnabled } from '../common/worker-mode';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { TrackingDrizzleRepository } from './tracking-drizzle.repository';
import { selectTrackingWrites } from './tracking-drizzle-selection';

/** Rows touched per loop iteration — keeps each write short and lock-scalable. */
const BATCH_SIZE = 1000;

/** Retention windows (design §12). Raw PII is bound to 90 days; replay archives 2 years. */
export const RETENTION_ANONYMIZE_DAYS = 90; // context identifiers + snapshot payloads
export const RETENTION_OUTBOX_DAYS = 30; // terminal outboxes + their dispatch events
export const RETENTION_DISPATCH_DAYS = 365; // dispatch + dispatch-event audit rows
export const RETENTION_ARCHIVE_DAYS = 730; // snapshots → replay archive, then purge

/** Cadence of the scheduled sweep (matches the other tracking schedulers). */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

const TERMINAL_OUTBOX_STATUS = ['SENT', 'DEAD'] as const;

export interface RetentionCleanupSummary {
  contextsAnonymized: number;
  payloadsNulled: number;
  terminalOutboxesPurged: number;
  dispatchesPurged: number;
  dispatchEventsPurged: number;
  snapshotsArchived: number;
  snapshotsPurged: number;
  pageViewsPurged: number;
}

/** Aggregated outcome of `archiveAndPurgeSnapshots` for a sweep. */
interface ArchivePurgeResult {
  snapshotsArchived: number;
  snapshotsPurged: number;
}

const EMPTY_SUMMARY: RetentionCleanupSummary = {
  contextsAnonymized: 0,
  payloadsNulled: 0,
  terminalOutboxesPurged: 0,
  dispatchesPurged: 0,
  dispatchEventsPurged: 0,
  snapshotsArchived: 0,
  snapshotsPurged: 0,
  pageViewsPurged: 0,
};

/**
 * RetentionCleanupService (design §12) — the scheduled, batched retention and
 * anonymization substrate that bounds how long raw PII lives in the tracking
 * store while preserving what a 2-year replay needs:
 *
 *  1. `anonymizeContexts`   — 90d: wipe identifiers/ip/ua/url/referrer, keep
 *                             ctxId/externalId/timestamps.
 *  2. `nullSnapshotPayloads`— 90d: drop the raw payload from old snapshots
 *                             (envelope eventId/eventType/eventTime stays).
 *  3. `purgeTerminalOutboxes`— 30d: delete SENT/DEAD outboxes + their
 *                             dispatch events.
 *  4. `purgeOldDispatches`  — 1y: delete dispatch + dispatch-event audit rows.
 *  5. `archiveAndPurgeSnapshots` — 2y: for not-yet-archived snapshots, write a
 *                             PII-stripped `TrackingReplayArchive` (email/phone
 *                             → SHA-256 hashes) when the outbox reached a
 *                             terminal state, then delete the snapshot + its
 *                             outbox + dispatch rows in one short transaction.
 *
 * Every job walks its table in id-ascending cursor pages of 1000, re-applying
 * the full predicate on the write so a row that changed between read and write
 * is never touched twice. `RETENTION_ENABLED=false` disables the whole sweep
 * (default: enabled). `OnModuleInit` runs one sweep at boot, then every 6h.
 */
@Injectable()
export class RetentionCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RetentionCleanupService.name);
  private readonly normalizer = new TrackingNormalizer();
  private readonly enabled: boolean;
  private readonly pageViewRetentionDays: number;
  private timer: NodeJS.Timeout | null = null;

  private readonly drizzleWrites?: TrackingDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleWrites = database ? new TrackingDrizzleRepository(database) : undefined;
    // Env vars are strings; treat only an explicit 'false' as disabled.
    this.enabled =
      String(config.get<string>('RETENTION_ENABLED') ?? 'true').toLowerCase() !==
      'false';
    // PageView rows feed arbitrary-range analytics, so there is NO
    // default deletion window: unset/0/non-numeric = keep forever.
    // An operator opts in with PAGEVIEW_RETENTION_DAYS (>= 30 enforced
    // so a typo like "7" cannot wipe analytics history).
    const parsedDays = Number(
      config.get<string>('PAGEVIEW_RETENTION_DAYS') ?? 0,
    );
    this.pageViewRetentionDays =
      Number.isFinite(parsedDays) && parsedDays >= 30 ? parsedDays : 0;
  }

  private drizzleWrite() { return selectTrackingWrites(this.flags, this.drizzleWrites); }
  private async runBatches(fn: (cursor?: string) => Promise<{ count: number; nextCursor?: string; done: boolean }>): Promise<number> {
    let total = 0; let cursor: string | undefined;
    while (true) {
      const batch = await fn(cursor);
      total += batch.count;
      if (batch.done) break;
      cursor = batch.nextCursor;
    }
    return total;
  }

  /** Run every job once per active tenant. `now` is injectable for tests. */
  async runCleanup(now = new Date()): Promise<RetentionCleanupSummary> {
    if (!this.enabled) {
      this.logger.warn('Retention cleanup skipped: RETENTION_ENABLED=false');
      return { ...EMPTY_SUMMARY };
    }
    const started = Date.now();
    const summary = { ...EMPTY_SUMMARY };

    await runPerTenant(this.tenantRegistry, async () => {
      const tenantSummary = await this.runCleanupForTenant(now);
      for (const key of Object.keys(summary) as Array<
        keyof RetentionCleanupSummary
      >) {
        summary[key] += tenantSummary[key];
      }
    });

    this.logger.log(
      `Retention cleanup finished in ${Date.now() - started}ms: ${JSON.stringify(summary)}`,
    );
    return summary;
  }

  private async runCleanupForTenant(
    now: Date,
  ): Promise<RetentionCleanupSummary> {
    return {
      contextsAnonymized: await this.anonymizeContexts(now),
      payloadsNulled: await this.nullSnapshotPayloads(now),
      terminalOutboxesPurged: await this.purgeTerminalOutboxes(now),
      ...(await this.purgeOldDispatches(now)),
      ...(await this.archiveAndPurgeSnapshots(now)),
      pageViewsPurged: await this.purgeOldPageViews(now),
    };
  }

  /**
   * 90d — wipe PII columns from stale contexts while keeping the identity keys
   * (ctxId/externalId) and timestamps that joins and funnels still need.
   */
  async anonymizeContexts(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RETENTION_ANONYMIZE_DAYS * 86_400_000);
    const dw = this.drizzleWrite();
    return this.runBatches((c) => dw.repository.anonymizeContextsBatch(dw.tenantId, cutoff, c, BATCH_SIZE));
  }

  /**
   * 90d — drop the raw payload from old snapshots. The envelope
   * (eventId/eventType/eventTime/orderId/ctxId) survives for joins and the
   * 2-year archive pass. `Prisma.JsonNull` (not SQL NULL) is stored because the
   * column is NOT NULL; the predicate re-checks JSON-null so an already-nulled
   * row is not visited twice.
   */
  async nullSnapshotPayloads(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RETENTION_ANONYMIZE_DAYS * 86_400_000);
    const dw = this.drizzleWrite();
    return this.runBatches((c) => dw.repository.nullSnapshotPayloadsBatch(dw.tenantId, cutoff, c, BATCH_SIZE));
  }

  /**
   * 30d — delete terminal (SENT/DEAD) outboxes dispatched more than 30 days ago
   * and the dispatch events that reference their snapshotIds. Non-terminal rows
   * (PENDING/CLAIMED/FAILED) are left for the reconciler/replay machinery.
   */
  async purgeTerminalOutboxes(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RETENTION_OUTBOX_DAYS * 86_400_000);
    const dw = this.drizzleWrite();
    return this.runBatches((c) => dw.repository.purgeTerminalOutboxesBatch(dw.tenantId, cutoff, c, BATCH_SIZE));
  }

  /** 1y — delete dispatch + dispatch-event audit rows older than a year. */
  async purgeOldDispatches(
    now = new Date(),
  ): Promise<Pick<RetentionCleanupSummary, 'dispatchesPurged' | 'dispatchEventsPurged'>> {
    const cutoff = new Date(now.getTime() - RETENTION_DISPATCH_DAYS * 86_400_000);
    const dw = this.drizzleWrite();
    {
      return {
        dispatchesPurged: await this.runBatches((c) => dw.repository.purgeByAgeBatch(dw.tenantId, 'dispatch', cutoff, c, BATCH_SIZE)),
        dispatchEventsPurged: await this.runBatches((c) => dw.repository.purgeByAgeBatch(dw.tenantId, 'dispatchEvent', cutoff, c, BATCH_SIZE)),
      };
    }
  }

  /**
   * 2y — archive-then-purge: for not-yet-archived snapshots write a PII-stripped
   * `TrackingReplayArchive` (configSnapshot from the outbox, versions rebuilt
   * from the dispatch rows) when the outbox reached a terminal state, then — in
   * one short transaction, archive first — delete the snapshot, its outbox, its
   * dispatch rows and their dispatch events. An already-anonymized snapshot
   * (payload JSON-null) is archived with the null payload; its envelope fields
   * are preserved so replay still knows what the event was.
   */
  async archiveAndPurgeSnapshots(now = new Date()): Promise<ArchivePurgeResult> {
    const cutoff = new Date(now.getTime() - RETENTION_ARCHIVE_DAYS * 86_400_000);
    const dw = this.drizzleWrite();
    {
      let snapshotsArchived = 0; let snapshotsPurged = 0; let cursor: string | undefined;
      while (true) {
        const batch = await dw.repository.archiveSnapshotsBatch(
          dw.tenantId, cutoff, cursor, BATCH_SIZE,
          (snap, outbox, dispatches) => {
            const status = (outbox?.status as string | undefined) ?? null;
            if (outbox && status !== 'SENT' && status !== 'DEAD') return null;
            const payload = snap.payload as TrackingSnapshotPayload | null;
            return {
              snapshotId: snap.id, eventId: snap.eventId, eventType: snap.eventType,
              eventTime: snap.eventTime,
              archivedPayload: payload == null ? null : this.stripPii(payload),
              configSnapshot: outbox?.configSnapshot ?? {},
              versions: this.buildVersions(dispatches as never),
            };
          });
        snapshotsArchived += batch.archived;
        snapshotsPurged += batch.purged;
        if (batch.done) break;
        cursor = batch.nextCursor;
      }
      return { snapshotsArchived, snapshotsPurged };
    }
  }

  /**
   * Opt-in PageView purge (PAGEVIEW_RETENTION_DAYS, default off — see
   * constructor). Bounded id-cursor batches of 1000, predicate re-applied
   * on the delete, same shape as the dispatch purge. Uses the
   * (tenantId, timestamp, sessionId) index for the cutoff scan.
   */
  async purgeOldPageViews(now = new Date()): Promise<number> {
    if (this.pageViewRetentionDays <= 0) return 0;
    const cutoff = new Date(
      now.getTime() - this.pageViewRetentionDays * 86_400_000,
    );
    const dw = this.drizzleWrite();
    return this.runBatches((c) => dw.repository.purgeByAgeBatch(dw.tenantId, 'pageView', cutoff, c, BATCH_SIZE));
  }

  /** Start the 6h sweep loop (no-op when disabled or already running). */
  async start(): Promise<void> {
    if (this.timer || !this.enabled) return;
    this.timer = setInterval(() => {
      void this.runCleanup().catch((err) =>
        this.logger.error(`Retention cleanup iteration failed: ${err}`),
      );
    }, RUN_INTERVAL_MS);
    this.logger.log(
      `Tracking retention cleanup started (every ${RUN_INTERVAL_MS}ms)`,
    );
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async onModuleInit(): Promise<void> {
    // Worker split (WORKER_MODE): the retention sweep (boot run + 6h loop)
    // is scheduler work — the api process owns it. In `worker` mode this
    // process only consumes jobs. (The sweep is idempotent and
    // claim-safe, so this is about single ownership, not correctness.)
    if (!schedulersEnabled()) {
      this.logger.log(
        'Tracking retention cleanup skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    await this.start();
    if (this.enabled) {
      await this.runCleanup().catch((err) =>
        this.logger.error(`Retention cleanup at boot failed: ${err}`),
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /**
   * Shared id-cursor batched purge used by the 1y dispatch cleanup. Kept
   * minimal here because the other jobs differ in their read/write shapes.
   */
  

  /**
   * Rebuild the archive `versions` from the snapshot's dispatch rows, mirroring
   * the dispatcher's buildVersions shape (§4.10) so replay can still pin each
   * provider's adapter against what it ran under.
   */
  private buildVersions(
    dispatches: Array<{
      provider: string;
      adapterVersion: number | null;
      providerApiVersion: string | null;
    }>,
  ): Record<string, unknown> {
    const providers: Record<string, { adapterVersion: number | null; providerApiVersion: string | null }> =
      {};
    for (const d of dispatches) {
      if (d.adapterVersion != null || d.providerApiVersion != null) {
        providers[d.provider] = {
          adapterVersion: d.adapterVersion,
          providerApiVersion: d.providerApiVersion,
        };
      }
    }
    const first = dispatches[0];
    return {
      schemaVersion: SCHEMA_VERSION,
      payloadVersion: SCHEMA_VERSION,
      normalizerVersion: this.normalizer.version,
      adapterVersion: first?.adapterVersion ?? null,
      providerApiVersion: first?.providerApiVersion ?? null,
      providers,
    };
  }

  /**
   * PII-stripping for the archived payload (privacy §12) — mirrors
   * ReplayService: customer email/phone become SHA-256 hashes via the
   * normalizer; a value that cannot be hashed (synthetic email, unresolved
   * bare-local phone) is dropped rather than archived raw.
   */
  private stripPii(payload: TrackingSnapshotPayload): Record<string, unknown> {
    const out: Record<string, unknown> = { ...payload };
    if (payload.customer && typeof payload.customer === 'object') {
      const customer: Record<string, unknown> = { ...payload.customer };
      if (customer.email) {
        const hash = this.normalizer.hashEmail(customer.email as string);
        if (hash) customer.email = hash;
        else delete customer.email;
      }
      if (customer.phone) {
        const hash = this.normalizer.hashPhone(
          customer.phone as string,
          (customer.country as string) || undefined,
        );
        if (hash) customer.phone = hash;
        else delete customer.phone;
      }
      out.customer = customer;
    }
    return out;
  }
}
