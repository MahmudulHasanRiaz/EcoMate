/**
 * Packet37-B D4=A — stuck-QUEUED send sweep (relay + alert).
 *
 * Gap it closes (INBOX-CLAIM-OUTBOX-DESIGN §6): a crash
 * between QUEUED create and enqueue, a lost queue job, or a
 * claim-lost no-op completion orphans the row until a client
 * repost heals it. Every minute, per ACTIVE tenant (tenant
 * registry — no cross-tenant scan, no SECURITY DEFINER, no
 * DDL), rows OUTBOUND QUEUED for >5m with no live claim are
 * re-enqueued to the tenant's ONE configured target
 * (SENDS.md rule 1: Go Redis list for canary tenants,
 * BullMQ `inbox-send` otherwise — never both, no fallback
 * between them) and one aggregated ops alert fires.
 *
 * Dual-path: this is new behaviour, so it rides the
 * existing 'inbox.claim-outbox' closure — flag OFF (default)
 * the sweep is a no-op for that tenant and today's send
 * path is byte-identical; flag ON the relay runs and the
 * claim fence makes any duplicate job a no-op. D5=A: no
 * SENDING status — staff keep seeing QUEUED. D8=A: BullMQ
 * owns retry timing (attempts 5, exponential backoff 5s,
 * same jobId `inbox-send-{messageId}`); no nextAttemptAt.
 *
 * Retained-job trap: BullMQ keeps completed/failed jobs
 * (removeOnComplete 100 / removeOnFail 1000), and re-adding
 * the same jobId while retained is a silent no-op — so the
 * relay inspects the existing job: waiting/delayed/active
 * means already queued (leave it), completed/failed means
 * remove then re-add. Go tenants use the sweep-only force
 * re-enqueue (the 24h dedupe key outlives a lost job).
 *
 * Exhausted rows (attempts >= 5, D8 budget spent but still
 * QUEUED) are alert-only: the sweep never grants a second
 * provider budget. Alert text carries counts/ages only —
 * no body, no customer data. OpsAlertsService throttles
 * per kind (15m) and never throws.
 *
 * Packet45-D actor/approval parity (Go Packet44-D): the
 * sweep re-enqueues under the row's ORIGINAL stamp actor,
 * never forging staff/approved. A stamped pending/rejected
 * row (AI draft awaiting human approval) is held
 * alert-only on BOTH targets — BullMQ attemptSend has no
 * approval gate, so holding here is the only fence on that
 * leg; only a human approval re-enqueue may flip it.
 *
 * Packet46-D eligibility (Go identical): held rows are
 * excluded in SQL and counted via stuckHeldApprovalCount,
 * so they cannot starve the bounded relay batch; rows
 * deferred by a future nextAttemptAt (Go backoff stamp)
 * are not relayed early. stuck still counts held rows.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { schedulersEnabled } from '../common/worker-mode';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import { OpsAlertsService } from '../observability/ops-alerts.service';
import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import {
  INBOX_STUCK_QUEUED_SECONDS,
  InboxClaimOutboxDrizzleRepository,
  inboxClaimOutboxFor,
} from './inbox-claim-outbox-drizzle.repository';
import {
  InboxSendEnqueueService,
  type GoSendActorKind,
} from './inbox-send-enqueue';

/** Tick cadence; the 5m threshold is the stuck age (D4). */
export const INBOX_STUCK_SWEEP_INTERVAL_MS = 60_000;
/** Bounded relay per tenant per tick, oldest first. */
export const INBOX_STUCK_SWEEP_BATCH = 100;

export interface InboxStuckSweepSummary {
  tenantsSwept: number;
  tenantsSkippedFlagOff: number;
  /** Rows found stuck + recoverable. */
  stuck: number;
  /** Rows actually re-enqueued to the tenant's one target. */
  reenqueued: number;
  /** BullMQ job already waiting/delayed/active — left alone. */
  alreadyQueued: number;
  /** Exhausted-but-QUEUED rows (alert-only, D8). */
  exhausted: number;
  /**
   * Stuck rows whose stamp approval is pending/rejected
   * (Packet45-D, Go HeldApproval parity): alert-only like
   * exhausted, never re-enqueued on either target.
   */
  heldApproval: number;
  oldestAgeSeconds: number;
  errors: string[];
}

interface SweepQueueJob {
  getState: () => Promise<string>;
  remove: () => Promise<void>;
}

interface SweepQueue {
  add: (name: string, data: unknown, opts?: unknown) => Promise<unknown>;
  getJob?: (jobId: string) => Promise<SweepQueueJob | undefined>;
}

@Injectable()
export class InboxStuckSendSweepService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(InboxStuckSendSweepService.name);
  private readonly drizzleClaimRepo?: InboxClaimOutboxDrizzleRepository;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Optional() private readonly tenantRegistry?: TenantRegistryService,
    @Optional() private readonly sendEnqueue?: InboxSendEnqueueService,
    // Token string = @nestjs/bullmq getQueueToken('inbox-send'),
    // spelled out like InboxChannelsService (no queue import).
    @Optional()
    @Inject('BullQueue_inbox-send')
    private readonly sendQueue?: SweepQueue,
    @Optional() private readonly alerts?: OpsAlertsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
  ) {
    this.drizzleClaimRepo = database
      ? new InboxClaimOutboxDrizzleRepository(database)
      : undefined;
  }

  onModuleInit(): void {
    if (!schedulersEnabled()) {
      this.logger.log(
        'Inbox stuck-QUEUED sweep skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runSweep().catch((err) =>
        this.logger.error(
          `Inbox stuck-QUEUED sweep failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
    }, INBOX_STUCK_SWEEP_INTERVAL_MS);
    // Never hold the process open for the sweep tick.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One sweep across every ACTIVE tenant. Overlapping ticks skip. */
  async runSweep(): Promise<InboxStuckSweepSummary> {
    const summary: InboxStuckSweepSummary = {
      tenantsSwept: 0,
      tenantsSkippedFlagOff: 0,
      stuck: 0,
      reenqueued: 0,
      alreadyQueued: 0,
      exhausted: 0,
      heldApproval: 0,
      oldestAgeSeconds: 0,
      errors: [],
    };
    if (this.running) return summary;
    this.running = true;
    try {
      await runPerTenant(
        this.tenantRegistry,
        async (tenant) => {
          await this.sweepTenant(tenant.id, summary);
        },
        (tenantId, error) => {
          summary.errors.push(
            `tenant ${tenantId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        },
      );
    } finally {
      this.running = false;
    }
    if (
      summary.reenqueued > 0 ||
      summary.exhausted > 0 ||
      summary.heldApproval > 0 ||
      summary.errors.length > 0
    ) {
      this.logger.warn(
        `Inbox stuck-QUEUED sweep: stuck=${summary.stuck} ` +
          `reenqueued=${summary.reenqueued} ` +
          `alreadyQueued=${summary.alreadyQueued} ` +
          `exhausted=${summary.exhausted} ` +
          `heldApproval=${summary.heldApproval} ` +
          `oldestAgeSeconds=${summary.oldestAgeSeconds} ` +
          `tenants=${summary.tenantsSwept} errors=${summary.errors.length}`,
      );
      await this.alerts
        ?.sendAlert({
          kind: 'inbox-stuck-queued',
          subject:
            `Inbox stuck QUEUED sends: ${summary.reenqueued} re-enqueued, ` +
            `${summary.exhausted} exhausted, ${summary.heldApproval} held-approval`,
          text:
            `Stuck-QUEUED sweep (>${INBOX_STUCK_QUEUED_SECONDS}s, no live claim) ` +
            `across ${summary.tenantsSwept} tenant(s): ` +
            `${summary.stuck} stuck, ${summary.reenqueued} re-enqueued to the ` +
            `tenant's single send target, ${summary.alreadyQueued} already ` +
            `queued, ${summary.exhausted} exhausted-but-QUEUED (alert-only, ` +
            `retry budget spent), ${summary.heldApproval} held for approval ` +
            `(alert-only, pending/rejected stamp), oldest age ${summary.oldestAgeSeconds}s, ` +
            `${summary.errors.length} tenant error(s). ` +
            `Rows stay QUEUED (no SENDING state); BullMQ/Go retry timing unchanged.`,
        })
        .catch(() => undefined);
    }
    return summary;
  }

  private async sweepTenant(
    tenantId: string,
    summary: InboxStuckSweepSummary,
  ): Promise<void> {
    // Flag OFF (default): no sweep, today's path untouched.
    // Enabled-but-unwired throws into runPerTenant's onError.
    const claim = inboxClaimOutboxFor(
      this.drizzleClaimRepo,
      this.flags,
      tenantId,
    );
    if (!claim) {
      summary.tenantsSkippedFlagOff += 1;
      return;
    }
    summary.tenantsSwept += 1;
    const rows = await claim.repository.stuckQueued(
      tenantId,
      INBOX_STUCK_QUEUED_SECONDS,
      INBOX_STUCK_SWEEP_BATCH,
    );
    summary.exhausted += await claim.repository.stuckExhaustedCount(
      tenantId,
      INBOX_STUCK_QUEUED_SECONDS,
    );
    // Packet46-D: held rows counted by leg, not relay batch.
    const held = await claim.repository.stuckHeldApprovalCount(
      tenantId,
      INBOX_STUCK_QUEUED_SECONDS,
    );
    summary.heldApproval += held;
    summary.stuck += rows.length + held;
    for (const row of rows) {
      summary.oldestAgeSeconds = Math.max(
        summary.oldestAgeSeconds,
        row.ageSeconds,
      );
      // Packet45-D approval seam (Go parity), defence in
      // depth: SQL already excludes held rows (Packet46-D),
      // but a stamped pending/rejected row reaching here is
      // still held, never swept as approved — either target.
      if (row.approvalState !== '' && row.approvalState !== 'approved') {
        summary.heldApproval += 1;
        continue;
      }
      // Original actor from the stamp (ai/system/staff);
      // never-claimed rows default staff from senderUserId
      // (Go sweeper / buildGoSendJob parity). Unknown kinds
      // fall back to staff, never propagate junk.
      const actor: { kind: GoSendActorKind; userId: string | null } =
        row.actorKind === 'staff' ||
        row.actorKind === 'ai' ||
        row.actorKind === 'system' ||
        row.actorKind === 'customer'
          ? { kind: row.actorKind, userId: row.actorUserId }
          : { kind: 'staff', userId: row.senderUserId };
      if (actor.userId === null && actor.kind === 'staff') {
        actor.userId = row.senderUserId;
      }
      try {
        const outcome = await this.reenqueue(tenantId, row.id, actor);
        if (outcome === 'reenqueued') summary.reenqueued += 1;
        else summary.alreadyQueued += 1;
      } catch (error) {
        // One row's enqueue failure never blocks the rest;
        // the row stays QUEUED for the next tick.
        summary.errors.push(
          `tenant ${tenantId} message ${row.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  /**
   * Re-enqueue to exactly ONE target (SENDS.md rule 1).
   * Go tenants: sweep-only force re-enqueue under the
   * original stamp actor. BullMQ: same jobId + D8 retry
   * opts (job carries no actor — claimSend preserves the
   * stamp actor/approval, and held rows never reach here);
   * a retained completed/failed job is removed first
   * (re-adding its id would no-op), a waiting/delayed/
   * active job is already queued.
   */
  private async reenqueue(
    tenantId: string,
    messageId: string,
    actor: { kind: GoSendActorKind; userId: string | null },
  ): Promise<'reenqueued' | 'already-queued'> {
    if (this.sendEnqueue?.usesGoSender(tenantId)) {
      await this.sendEnqueue.reenqueueGoSend({ tenantId, messageId, actor });
      return 'reenqueued';
    }
    if (!this.sendQueue) {
      throw new Error(
        'Inbox send queue is not injected in this process; message stays QUEUED',
      );
    }
    const jobId = `inbox-send-${messageId}`;
    const existing = await this.sendQueue.getJob?.(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
      } else {
        return 'already-queued';
      }
    }
    await this.sendQueue.add(
      'send',
      { tenantId, messageId },
      {
        jobId,
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 1000,
      },
    );
    return 'reenqueued';
  }
}
