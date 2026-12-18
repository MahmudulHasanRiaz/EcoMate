/**
 * SyncRunService — central-commerce §8.1 (P4) + P11 operations.
 *
 * Owns SyncRun begin/finish (+windowDays/wideningReason), SyncRunItem writes
 * and SyncAttempt history. `finish()` computes PARTIAL when failed > 0 AND
 * (created + updated) > 0. All writes awaited — never swallowed (§4.2).
 *
 * P11: `begin()` resolves the correlation id from `correlationIdStorage`
 * when the caller passes none (§10/§12 — the previously unused storage is
 * now wired in); every write emits a structured `store-sync` log line with
 * runId/storeId/provider/externalObjectId/correlationId/durationMs/status/
 * errorCategory. `SyncRun` carries `correlationId` as a real column;
 * `SyncRunItem`/`SyncAttempt` have no provider/correlationId columns
 * (additive-only programme — no migration in P11), so those two travel in
 * the log line. Repeated-failure emails fan out best-effort via
 * SyncNotifyService (never throws into the engine).
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresWritesDrizzleRepository,
  storesDrizzleWrite,
} from '../stores-writes-drizzle.repository';
import {
  StoresSyncExactlyOnceDrizzleRepository,
  storesSyncExactlyOnce,
} from '../stores-sync-exactly-once-drizzle.repository';
import { currentCorrelationId, logSync } from './store-sync-logger';
import { sanitizeIssueMessage } from './issue-message';
import { SyncNotifyService } from './sync-notify.service';
import { PlatformBindingClient } from '../../external-stores/platform-binding.client';

/** Truncate error text for the platform sync-report (DTO caps lastError at 1000 chars). */
const SYNC_REPORT_ERROR_MAX = 950;
/** A specific issue reported within this window wins over finish()'s count-based message. */
const RECENT_ISSUE_WINDOW_MS = 10 * 60_000;

export type SyncScope = 'PRODUCT' | 'STOCK' | 'ORDER_INGEST' | 'ORDER_PUSH' | 'RECONCILE' | 'MAINTENANCE' | 'PUBLISH' | 'PRODUCT_IMPORT';
export type TriggerType = 'MANUAL' | 'SCHEDULED' | 'WEBHOOK' | 'RETRY' | 'SYSTEM';

export interface SyncRunItemInput {
  storeId?: string;
  productId?: string;
  objectType: string;
  externalObjectId?: string;
  status: string;
  reason?: string;
  field?: string;
  auditLevel?: string;
  durationMs?: number;
  errorCategory?: string;
  /** No DB column (P11 additive-only) — carried in the structured log. */
  provider?: string;
  /** No DB column (P11 additive-only) — carried in the structured log. */
  correlationId?: string;
}

@Injectable()
export class SyncRunService {
  private readonly logger = new Logger(SyncRunService.name);
  /** storeId → last issue-report timestamp (see finish(): a specific issue message must survive the run's completion report). */
  private readonly lastIssueReportedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notify?: SyncNotifyService,
    // SaaS §6.2: sync-report to the platform (console panel lastSyncAt /
    // lastError). Trailing @Optional so specs constructing the service
    // manually keep working; production always wires it. Best-effort only
    // — a report failure never throws into the run flow (R-2).
    @Optional() private readonly bindingClient?: PlatformBindingClient,
    // Packet19a ('stores.writes', flag OFF): issue rows only
    // (resolveIssue/upsertIssue). Run/attempt lifecycle stays
    // Prisma — sync exactly-once. Trailing @Optional so manual
    // spec constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleWrites = database
      ? new StoresWritesDrizzleRepository(database)
      : undefined;
    this.drizzleSync = database
      ? new StoresSyncExactlyOnceDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleWrites?: StoresWritesDrizzleRepository;
  private readonly drizzleSync?: StoresSyncExactlyOnceDrizzleRepository;

  private drizzleWrite() {
    return storesDrizzleWrite(this.flags, this.drizzleWrites);
  }

  /**
   * Packet27-D ('stores.sync-exactly-once', flag OFF): run/
   * attempt lifecycle + decision reads convert whole-method
   * (each leg one autocommit today; reportSync/notify stay
   * post-commit external). Context-less legs stay Prisma.
   * See stores-sync-exactly-once-drizzle.repository.ts header.
   */
  private drizzleSyncOnce() {
    return storesSyncExactlyOnce(this.flags, this.drizzleSync);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async begin(opts: {
    scope: SyncScope;
    triggerType?: TriggerType;
    storeId?: string;
    initiatedById?: string;
    windowDays?: number;
    wideningReason?: string;
    correlationId?: string;
    /** Import fan-out (§10.3): a page job's child run points at its batch run. */
    parentRunId?: string;
    /** Import batch runs store run options + decisions here (§10.5). */
    metadata?: Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }): Promise<any> {
    // P11 §10/§12: ambient request correlation id when the caller passes none.
    const correlationId = opts.correlationId ?? currentCorrelationId() ?? randomUUID();
    const drizzle = this.drizzleSyncOnce();
    const run = drizzle
      ? await drizzle.repository.beginSyncRun(drizzle.tenantId, {
          scope: opts.scope,
          triggerType: opts.triggerType ?? 'MANUAL',
          storeId: opts.storeId,
          initiatedById: opts.initiatedById,
          windowDays: opts.windowDays,
          wideningReason: opts.wideningReason,
          correlationId,
          parentRunId: opts.parentRunId,
          metadata: opts.metadata,
        })
      : await this.prisma.syncRun.create({
      data: {
        scope: opts.scope as any,
        triggerType: (opts.triggerType ?? 'MANUAL') as any,
        storeId: opts.storeId,
        initiatedById: opts.initiatedById,
        windowDays: opts.windowDays,
        wideningReason: opts.wideningReason,
        correlationId,
        parentRunId: opts.parentRunId,
        metadata: opts.metadata as any,
          status: 'RUNNING' as any,
        },
      });
    logSync(this.logger, 'log', 'sync-run: begin', {
      runId: (run as any)?.id,
      storeId: opts.storeId,
      correlationId,
      status: 'RUNNING',
      scope: opts.scope,
    });
    return run;
  }

  async recordItem(runId: string, item: SyncRunItemInput) {
    await this.recordItems(runId, [item]);
  }

  /**
   * Batch form of recordItem (Round 3): ONE multi-row insert for a
   * whole field loop's audit rows instead of one round trip per field
   * (~24/product/sweep at catalogue scale). Rows, order and log lines
   * are identical to sequential recordItem calls — only the insert is
   * batched; the field-level audit trail (§8.11) is never aggregated.
   * Falls back to per-row creates only when the delegate has no
   * createMany (unit-spec stubs; production Prisma always has it).
   */
  async recordItems(runId: string, items: SyncRunItemInput[]) {
    if (items.length === 0) return;
    const data = items.map((item) => ({
      runId,
      storeId: item.storeId,
      productId: item.productId,
      objectType: item.objectType as any,
      externalObjectId: item.externalObjectId,
      status: item.status as any,
      reason: item.reason,
      field: item.field,
      auditLevel: item.auditLevel,
      durationMs: item.durationMs,
      errorCategory: item.errorCategory,
    }));
    const drizzle = this.drizzleSyncOnce();
    if (drizzle) {
      await drizzle.repository.recordSyncRunItems(drizzle.tenantId, runId, data);
    } else {
    const delegate = this.prisma.syncRunItem as any;
    if (typeof delegate.createMany === 'function') {
      await delegate.createMany({ data });
    } else {
      for (const row of data) await delegate.create({ data: row });
    }
    }
    for (const item of items) {
      logSync(this.logger, item.status === 'FAILED' ? 'warn' : 'log', 'sync-run: item', {
        runId,
        storeId: item.storeId,
        provider: item.provider,
        externalObjectId: item.externalObjectId,
        correlationId: item.correlationId,
        durationMs: item.durationMs,
        status: item.status,
        errorCategory: item.errorCategory,
        objectType: item.objectType,
      });
    }
  }

  async recordAttempt(attempt: {
    runId?: string;
    storeId?: string;
    objectType: string;
    objectKey: string;
    productId?: string;
    field?: string;
    attemptNo?: number;
    status: string;
    errorCategory?: string;
    errorMessage?: string;
    nextRetryAt?: Date;
    /** No DB column (P11 additive-only) — carried in the structured log. */
    provider?: string;
    /** No DB column (P11 additive-only) — carried in the structured log. */
    correlationId?: string;
    /** Observed wall time for the attempt (logged; no DB column). */
    durationMs?: number;
    /** Remote identity when known (logged; DB carries it via objectKey). */
    externalObjectId?: string;
  }) {
    const drizzle = this.drizzleSyncOnce();
    if (drizzle) {
      await drizzle.repository.recordSyncAttempt(drizzle.tenantId, attempt);
    } else await this.prisma.syncAttempt.create({
      data: {
        runId: attempt.runId,
        storeId: attempt.storeId,
        objectType: attempt.objectType as any,
        objectKey: attempt.objectKey,
        productId: attempt.productId,
        field: attempt.field,
        attemptNo: attempt.attemptNo ?? 1,
        status: attempt.status as any,
        errorCategory: attempt.errorCategory,
        errorMessage: attempt.errorMessage,
        nextRetryAt: attempt.nextRetryAt,
      },
    });
    logSync(this.logger, attempt.status === 'FAILED' || attempt.status === 'DEAD' ? 'warn' : 'log', 'sync-run: attempt', {
      runId: attempt.runId,
      storeId: attempt.storeId,
      provider: attempt.provider,
      externalObjectId: attempt.externalObjectId,
      correlationId: attempt.correlationId,
      durationMs: attempt.durationMs,
      status: attempt.status,
      errorCategory: attempt.errorCategory,
      objectType: attempt.objectType,
      objectKey: attempt.objectKey,
    });
  }

  /**
   * Auto-resolve a stale OPEN issue when its cause is gone (e.g. MISSING_SKU
   * after the operator assigns an SKU). Keeps the compact-state row with an
   * audit note instead of deleting history.
   */
  async resolveIssue(
    storeId: string,
    code: string,
    objectKey: string,
    note: string,
  ): Promise<void> {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.resolveSyncIssue(
        drizzle.tenantId, storeId, code, objectKey, note,
      );
      return;
    }
    await this.prisma.storeSyncIssue.updateMany({
      where: { storeId, code, objectKey, status: 'OPEN' as any },
      data: {
        status: 'RESOLVED' as any,
        resolvedAt: new Date(),
        resolveNote: note,
      } as any,
    });
  }

  async upsertIssue(issue: {
    storeId: string;
    code: string;
    objectType: string;
    objectKey: string;
    productId?: string;
    field?: string;
    message: string;
  }) {
    // Operator-facing: never persist UUIDs/hashes embedded in messages.
    issue = { ...issue, message: sanitizeIssueMessage(issue.message) };
    const drizzle = this.drizzleWrite();
    let row: any;
    if (drizzle) {
      row = await drizzle.repository.upsertSyncIssue(drizzle.tenantId, issue);
    } else {
    const existing = await this.prisma.storeSyncIssue.findUnique({
      where: { storeId_code_objectKey: { storeId: issue.storeId, code: issue.code, objectKey: issue.objectKey } },
    });
    // BR-19 compact-state rule: repeated failures update ONE row (occurrences
    // + message), never N rows — 200 failed attempts yield exactly one OPEN
    // issue (proven in sync-retention.spec).
    if (existing) {
      row = await this.prisma.storeSyncIssue.update({
        where: { id: existing.id },
        data: {
          occurrences: { increment: 1 },
          message: issue.message,
          productId: issue.productId,
          field: issue.field,
          // A RESOLVED issue that recurs must reopen — otherwise the
          // resolve note permanently hid a live failure. IGNORED stays
          // ignored: that was an explicit operator decision.
          ...(existing.status === 'RESOLVED'
            ? { status: 'OPEN' as any, resolvedAt: null, resolveNote: null }
            : {}),
        },
      });
    } else {
      row = await this.prisma.storeSyncIssue.create({
        data: {
          storeId: issue.storeId,
          code: issue.code,
          objectType: issue.objectType as any,
          objectKey: issue.objectKey,
          productId: issue.productId,
          field: issue.field,
          message: issue.message,
          status: 'OPEN' as any,
        },
      });
    }
    }
    logSync(this.logger, 'warn', `sync-run: issue ${issue.code}`, {
      storeId: issue.storeId,
      status: row?.status ?? 'OPEN',
      objectType: issue.objectType,
      objectKey: issue.objectKey,
    });
    // Repeated-failure email: best-effort, never throws into the engine.
    if (this.notify && row?.occurrences) {
      await this.notify
        .notifyIfRepeated(issue.storeId, {
          code: issue.code,
          objectKey: issue.objectKey,
          occurrences: row.occurrences as number,
          message: issue.message,
        })
        .catch(() => undefined);
    }
    // SaaS §6.2: the specific error reaches the console panel's lastError.
    // (finish() omits lastError when a recent issue report exists, so this
    // specific message is not clobbered by the count-based one.)
    this.lastIssueReportedAt.set(issue.storeId, Date.now());
    void this.reportSync(issue.storeId, {
      lastError: issue.message.slice(0, SYNC_REPORT_ERROR_MAX),
    });
    return row;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async finish(runId: string, counts: { created: number; updated: number; skipped?: number; failed: number }): Promise<any> {
    const failed = counts.failed;
    const succeeded = counts.created + counts.updated;
    const status = failed === 0 ? 'SUCCESS' : succeeded > 0 ? 'PARTIAL' : 'FAILED';
    const drizzle = this.drizzleSyncOnce();
    const run = drizzle
      ? await drizzle.repository.finishSyncRun(drizzle.tenantId, runId, status, {
          createdCount: counts.created,
          updatedCount: counts.updated,
          skippedCount: counts.skipped ?? 0,
          failedCount: failed,
          totalCount: succeeded + failed + (counts.skipped ?? 0),
        })
      : await this.prisma.syncRun.update({
      where: { id: runId },
      data: {
        status: status as any,
        createdCount: counts.created,
        updatedCount: counts.updated,
        skippedCount: counts.skipped ?? 0,
        failedCount: failed,
        totalCount: succeeded + failed + (counts.skipped ?? 0),
          finishedAt: new Date(),
        },
      });
    // SaaS §6.2: completion report for the console panel. Success clears
    // lastError; failure sends the count-based message UNLESS a specific
    // issue was just reported for this store (upsertIssue above — the
    // specific message wins). Runs without a store (batch/audit runs)
    // report nothing — there is no binding to report to.
    const storeId = (run as any)?.storeId as string | undefined;
    if (storeId) {
      const recentIssue =
        Date.now() - (this.lastIssueReportedAt.get(storeId) ?? 0) < RECENT_ISSUE_WINDOW_MS;
      void this.reportSync(storeId, {
        lastSyncAt: new Date().toISOString(),
        ...(failed === 0
          ? { lastError: null }
          : recentIssue
            ? {}
            : {
                lastError: `Sync run ${status}: ${failed} failed item(s), ${succeeded} succeeded`,
              }),
      });
    }
    return run;
  }

  /**
   * Best-effort sync-report POST (SaaS §6.2). Never throws — the caller
   * fire-and-forgets it (void + this catch), so a platform outage or an
   * unconfigured platform link can never fail a sync run. A 404 (binding
   * gone, e.g. force-unbound) is silently fine.
   */
  private async reportSync(
    storeId: string,
    input: { lastSyncAt?: string; lastError?: string | null },
  ): Promise<void> {
    if (!this.bindingClient) return;
    try {
      await this.bindingClient.syncReport(storeId, input);
    } catch (err) {
      this.logger.warn(
        `sync-report for store ${storeId} failed (non-propagating): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async cancel(runId: string): Promise<any> {
    const drizzle = this.drizzleSyncOnce();
    if (drizzle) return drizzle.repository.cancelSyncRun(drizzle.tenantId, runId);
    return this.prisma.syncRun.update({
      where: { id: runId },
      data: { status: 'CANCELLED' as any, finishedAt: new Date() },
    });
  }

  async countAttempts(storeId: string, objectKey: string): Promise<number> {
    const drizzle = this.drizzleSyncOnce();
    if (drizzle) {
      return drizzle.repository.countSyncAttempts(drizzle.tenantId, storeId, objectKey);
    }
    return this.prisma.syncAttempt.count({ where: { storeId, objectKey } });
  }

  /**
   * Import §10.4: server-side count-by-reason over a batch run AND its
   * child runs. The run-items endpoint caps at 500, so the UI must never
   * count Linked/Created/Skipped/Failed by paging items — this groupBy is
   * exact at any import size. Returns one row per distinct reason string
   * (NULL reasons collapse to the empty key).
   */
  async countItemsByReason(runIds: string[]): Promise<Array<{ reason: string; count: number }>> {
    if (runIds.length === 0) return [];
    const drizzle = this.drizzleSyncOnce();
    if (drizzle) {
      return drizzle.repository.countSyncItemsByReason(drizzle.tenantId, runIds);
    }
    const rows = await this.prisma.syncRunItem.groupBy({
      by: ['reason'],
      where: { runId: { in: runIds } },
      _count: { _all: true },
    });
    return (rows as Array<{ reason: string | null; _count: { _all: number } }>).map((r) => ({
      reason: r.reason ?? '',
      count: r._count._all,
    }));
  }

  /** Import §10.3: the child runs of one batch run (completion sweep). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async childRuns(batchRunId: string): Promise<any[]> {
    const drizzle = this.drizzleSyncOnce();
    if (drizzle) return drizzle.repository.childSyncRuns(drizzle.tenantId, batchRunId);
    return this.prisma.syncRun.findMany({
      where: { parentRunId: batchRunId },
      orderBy: { startedAt: 'asc' },
    });
  }
}
