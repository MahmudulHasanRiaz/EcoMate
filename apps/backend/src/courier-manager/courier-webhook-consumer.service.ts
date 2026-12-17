import {
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Inject,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  Prisma,
  WebhookAttemptOutcome,
  WebhookAttemptStage,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { processorsEnabled } from '../common/worker-mode';
import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { CourierWebhookService } from './courier-webhook.service';
import { WebhookAttemptService } from './webhook-attempt.service';
import { redactSecrets } from './courier-manager.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { courierDrizzleWebhookConsumer } from './courier-webhook-consumer-drizzle.repository';

/**
 * Go courier webhook intake — Node consumer (2026-12-10, GO-DESIGN §3.5).
 *
 * go-api is the intake front door (resolve tenant -> verify -> insert
 * CourierWebhookEvent + open WebhookAttempt -> ack). This service is the
 * processor: it poll-claims due ledger rows per tenant and applies each
 * through the EXISTING CourierWebhookService handlers — courier business
 * logic (order advance, returns, COD, settlement identifiers) stays in
 * Nest, unchanged.
 *
 * DARK BY DEFAULT: COURIER_WEBHOOK_CONSUMER_ENABLED must be exactly 'true'
 * or onModuleInit starts nothing. With the flag off (and Caddy still
 * routing courier webhooks to tenant-api) deploying this changes nothing
 * observable. Keep it enabled during rollback until PENDING/PROCESSING
 * drains to zero for the courier being flipped back.
 *
 * Semantics:
 * - Claim: one UPDATE ... FOR UPDATE SKIP LOCKED per tenant/tick. Due =
 *   PENDING with nextAttemptAt <= now, or PROCESSING whose lock is stale
 *   (visibility timeout — consumer crash mid-processing replays the event;
 *   handler locks/idempotency absorb the replay, same assumption as
 *   courier redelivery today).
 * - Ordering: a row is not claimable while an earlier PENDING/PROCESSING
 *   row exists for the same (courier, consignmentId). Claimed rows are
 *   applied in parallel ACROSS consignments (bounded lane pool) and
 *   sequentially in receivedAt order WITHIN one consignment, so a burst
 *   for many consignments no longer serialises behind one slow handler.
 *   Consignment-less rows are unordered (each its own lane).
 * - Throughput: batch 100, and pollTenant DRAINS — it keeps claiming
 *   full batches until a short/empty batch (capped per tick so one
 *   tenant cannot starve the others in runPerTenant) instead of
 *   waiting a whole poll interval per batch.
 * - Outcomes: success -> PROCESSED + attempt completed SUCCESS.
 *   HttpException 404 -> DEAD, attempt ORDER_NOT_FOUND, no retry (the
 *   event stays replayable after manual dispatch backfill instead of
 *   being lost on a non-retried 4xx). Other 4xx -> DEAD/PAYLOAD_INVALID.
 *   Transient -> back to PENDING on the tracking-outbox backoff schedule
 *   (1m/10m/1h/6h/24h), DEAD after COURIER_WEBHOOK_MAX_ATTEMPTS claims;
 *   the attempt row is completed only on a final outcome.
 * - Retention: PROCESSED rows swept after 30 days (aligns with attempts);
 *   DEAD rows are kept until manually replayed/discarded.
 */

export const COURIER_WEBHOOK_CONSUMER_ENABLED_ENV =
  'COURIER_WEBHOOK_CONSUMER_ENABLED';
export const COURIER_WEBHOOK_POLL_MS_ENV = 'COURIER_WEBHOOK_POLL_MS';
export const COURIER_WEBHOOK_MAX_ATTEMPTS_ENV = 'COURIER_WEBHOOK_MAX_ATTEMPTS';

const DEFAULT_POLL_MS = 1000;
const DEFAULT_MAX_ATTEMPTS = 8;
export const COURIER_WEBHOOK_BATCH_SIZE = 100;
/** Parallel apply lanes across consignments (per tenant). */
export const COURIER_WEBHOOK_APPLY_CONCURRENCY = 10;
/** Drain cap per tenant per tick: 10 x 100 = 1000 events, then the
 * next tick (1s) continues — bounds tenant monopolisation. */
export const COURIER_WEBHOOK_MAX_DRAIN_BATCHES = 10;
const STALE_LOCK_MS = 5 * 60_000;
const RETENTION_DAYS = 30;
const SWEEP_INTERVAL_MS = 60 * 60_000;

/** Tracking-outbox backoff schedule: 1m -> 10m -> 1h -> 6h -> 24h (capped). */
export const COURIER_WEBHOOK_RETRY_BACKOFF_MS = [
  1 * 60_000,
  10 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
];

export function courierWebhookRetryBackoffMs(attempt: number): number {
  const idx = Math.min(
    Math.max(attempt - 1, 0),
    COURIER_WEBHOOK_RETRY_BACKOFF_MS.length - 1,
  );
  return COURIER_WEBHOOK_RETRY_BACKOFF_MS[idx];
}

export interface CourierWebhookConsumerConfig {
  enabled: boolean;
  pollMs: number;
  maxAttempts: number;
}

export function parseCourierWebhookConsumerConfig(
  env: Record<string, string | undefined> = process.env,
): CourierWebhookConsumerConfig {
  const pollRaw = Number(env[COURIER_WEBHOOK_POLL_MS_ENV]);
  const maxRaw = Number(env[COURIER_WEBHOOK_MAX_ATTEMPTS_ENV]);
  return {
    // Dark by default: only the exact string 'true' enables polling.
    enabled: env[COURIER_WEBHOOK_CONSUMER_ENABLED_ENV] === 'true',
    pollMs:
      Number.isFinite(pollRaw) && pollRaw >= 100
        ? Math.floor(pollRaw)
        : DEFAULT_POLL_MS,
    maxAttempts:
      Number.isFinite(maxRaw) && maxRaw >= 1
        ? Math.floor(maxRaw)
        : DEFAULT_MAX_ATTEMPTS,
  };
}

/** Ack status per courier (attempt responseStatus parity with intake). */
const SUCCESS_STATUS: Record<string, number> = {
  steadfast: 200,
  pathao: 202,
  redx: 200,
  carrybee: 202,
};

export interface ClaimedCourierWebhookEvent {
  id: string;
  courier: string;
  payload: unknown;
  authResult: string;
  attemptId: string | null;
  correlationId: string;
  consignmentId: string | null;
  invoice: string | null;
  notificationType: string | null;
  attempts: number;
  receivedAt: Date;
}

@Injectable()
export class CourierWebhookConsumerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(CourierWebhookConsumerService.name);
  private readonly instanceId = `courier-consumer-${randomUUID().slice(0, 8)}`;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private lastSweepAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhookSvc: CourierWebhookService,
    private readonly attempts: WebhookAttemptService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  onModuleInit(): void {
    const config = parseCourierWebhookConsumerConfig();
    if (!config.enabled) {
      this.logger.log(
        'Courier webhook consumer disabled (COURIER_WEBHOOK_CONSUMER_ENABLED != true) — ledger not polled',
      );
      return;
    }
    // Worker split: this is queue-processor work (claim + apply
    // handlers), NOT scheduling — tenant-worker owns it, so a courier
    // burst never competes with HTTP on tenant-api. `all` (local/dev)
    // runs it too. The claim itself is SKIP-LOCKED safe across
    // instances either way. NOTE: the sweep rides this loop, so it
    // also runs on the worker — harmless (idempotent deleteMany).
    if (!processorsEnabled()) {
      this.logger.log(
        'Courier webhook consumer not started (WORKER_MODE=api — tenant-worker owns processing)',
      );
      return;
    }
    this.timer = setInterval(() => {
      void this.poll().catch((err) =>
        this.logger.error(
          `Courier webhook consumer poll failed: ${(err as Error)?.message?.slice(0, 300)}`,
        ),
      );
    }, config.pollMs);
    this.timer.unref?.();
    this.logger.log(
      `Courier webhook consumer started (poll every ${config.pollMs}ms, maxAttempts=${config.maxAttempts}, instance=${this.instanceId})`,
    );
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One poll tick across all ACTIVE tenants. Directly callable (tests,
   * manual drain); the enabled flag gates only the timer, not poll().
   * Returns the number of events brought to a final outcome or rescheduled.
   */
  async poll(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    let handled = 0;
    try {
      const sweepDue = Date.now() - this.lastSweepAt >= SWEEP_INTERVAL_MS;
      if (sweepDue) this.lastSweepAt = Date.now();
      await runPerTenant(this.tenantRegistry, async () => {
        handled += await this.pollTenant();
        if (sweepDue) await this.sweepProcessed();
      });
    } finally {
      this.polling = false;
    }
    return handled;
  }

  /**
   * Claim + apply for the tenant in the current ALS context, draining
   * full batches until a short/empty batch or the per-tick cap.
   */
  async pollTenant(batchSize = COURIER_WEBHOOK_BATCH_SIZE): Promise<number> {
    let handled = 0;
    for (let batch = 0; batch < COURIER_WEBHOOK_MAX_DRAIN_BATCHES; batch++) {
      const claimed = await this.claim(batchSize);
      if (claimed.length === 0) break;
      handled += await this.applyBatch(claimed);
      if (claimed.length < batchSize) break;
    }
    return handled;
  }

  /**
   * Apply one claimed batch: parallel across consignments, sequential
   * in receivedAt order within a consignment. A bounded lane pool
   * (not one promise per event) caps handler/DB concurrency; lanes
   * pull whole consignment groups, so ordering inside a group can
   * never interleave. ALS tenant context is captured by each async
   * chain from pollTenant's caller, so parallel lanes stay in-tenant.
   */
  private async applyBatch(
    claimed: ClaimedCourierWebhookEvent[],
  ): Promise<number> {
    const groups = new Map<string, ClaimedCourierWebhookEvent[]>();
    for (const event of claimed) {
      // Consignment-less rows are unordered: unique lane each.
      const key = event.consignmentId
        ? `${event.courier}|${event.consignmentId}`
        : `solo|${event.id}`;
      const group = groups.get(key);
      if (group) group.push(event);
      else groups.set(key, [event]);
    }
    const lanes = [...groups.values()];
    let next = 0;
    let handled = 0;
    const lane = async (): Promise<void> => {
      while (next < lanes.length) {
        const group = lanes[next++];
        for (const event of group) {
          await this.apply(event);
          handled++;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(COURIER_WEBHOOK_APPLY_CONCURRENCY, lanes.length) },
        () => lane(),
      ),
    );
    return handled;
  }

  private async claim(
    batchSize: number,
  ): Promise<ClaimedCourierWebhookEvent[]> {
    const dual = courierDrizzleWebhookConsumer(this.database, this.flags);
    try {
      if (dual) {
        return await dual.repository.claim(
          dual.tenantId,
          batchSize,
          this.instanceId,
          STALE_LOCK_MS,
        );
      }
      const rows = await this.prisma.$queryRaw<ClaimedCourierWebhookEvent[]>(
        Prisma.sql`
          UPDATE "CourierWebhookEvent" AS e
          SET status = 'PROCESSING',
              "lockedAt" = now(),
              "lockedBy" = ${this.instanceId},
              attempts = e.attempts + 1
          WHERE e.id IN (
            SELECT c.id FROM "CourierWebhookEvent" AS c
            WHERE c.tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid
              AND (
                (c.status = 'PENDING' AND c."nextAttemptAt" <= now())
                OR (
                  c.status = 'PROCESSING'
                  AND c."lockedAt" < now() - (${STALE_LOCK_MS}::int * interval '1 millisecond')
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM "CourierWebhookEvent" AS earlier
                WHERE earlier.tenant_id = c.tenant_id
                  AND earlier.courier = c.courier
                  AND c."consignmentId" IS NOT NULL
                  AND earlier."consignmentId" = c."consignmentId"
                  AND earlier.status IN ('PENDING', 'PROCESSING')
                  AND (earlier."receivedAt", earlier.id) < (c."receivedAt", c.id)
              )
            ORDER BY c."receivedAt" ASC, c.id ASC
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED
          )
          RETURNING e.id, e.courier, e.payload, e."authResult", e."attemptId",
                    e."correlationId", e."consignmentId", e.invoice,
                    e."notificationType", e.attempts, e."receivedAt"
        `,
      );
      return (rows ?? []).sort(
        (a, b) =>
          new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime() ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    } catch (err) {
      // A claim failure (e.g. table not migrated yet on a dark deploy)
      // must never crash the poll loop; next tick retries.
      this.logger.error(
        `Courier webhook claim failed: ${(err as Error)?.message?.slice(0, 300)}`,
      );
      return [];
    }
  }

  private handlerFor(
    courier: string,
  ): ((body: Record<string, unknown>) => Promise<unknown>) | null {
    switch (courier) {
      case 'steadfast':
        return (body) => this.webhookSvc.handleSteadfast(body);
      case 'pathao':
        return (body) => this.webhookSvc.handlePathao(body);
      case 'redx':
        return (body) => this.webhookSvc.handleRedx(body);
      case 'carrybee':
        return (body) => this.webhookSvc.handleCarrybee(body);
      default:
        return null;
    }
  }

  private async apply(event: ClaimedCourierWebhookEvent): Promise<void> {
    const startedAt = Date.now();
    const meta = {
      notificationType: event.notificationType ?? undefined,
      consignmentId: event.consignmentId ?? undefined,
      invoice: event.invoice ?? undefined,
    };
    const handler = this.handlerFor(event.courier);
    const payload = event.payload;
    if (
      !handler ||
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload)
    ) {
      await this.markDead(
        event,
        WebhookAttemptOutcome.PAYLOAD_INVALID,
        WebhookAttemptStage.PAYLOAD,
        400,
        !handler
          ? `Unknown courier: ${event.courier}`
          : 'Payload is not a JSON object',
        meta,
        startedAt,
      );
      return;
    }

    try {
      const result = await handler(payload as Record<string, unknown>);
      const message =
        result && typeof result === 'object' && 'message' in result
          ? String((result as { message: unknown }).message ?? '').slice(0, 500)
          : undefined;
      await this.updateEvent(event.id, {
        status: 'PROCESSED',
        processedAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
      });
      await this.completeAttempt(event, {
        responseStatus: SUCCESS_STATUS[event.courier] ?? 200,
        outcome: WebhookAttemptOutcome.SUCCESS,
        authResult: event.authResult,
        ...meta,
        message,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      if (err instanceof HttpException) {
        const status = err.getStatus();
        if (status === 404) {
          await this.markDead(
            event,
            WebhookAttemptOutcome.ORDER_NOT_FOUND,
            WebhookAttemptStage.ORDER_RESOLUTION,
            404,
            redactSecrets(err.message)?.slice(0, 500),
            meta,
            startedAt,
          );
          return;
        }
        if (status >= 400 && status < 500) {
          await this.markDead(
            event,
            WebhookAttemptOutcome.PAYLOAD_INVALID,
            WebhookAttemptStage.PAYLOAD,
            status,
            redactSecrets(err.message)?.slice(0, 500),
            meta,
            startedAt,
          );
          return;
        }
      }
      await this.rescheduleOrDead(event, err, meta, startedAt);
    }
  }

  private async rescheduleOrDead(
    event: ClaimedCourierWebhookEvent,
    err: unknown,
    meta: Record<string, string | undefined>,
    startedAt: number,
  ): Promise<void> {
    const { maxAttempts } = parseCourierWebhookConsumerConfig();
    const message =
      redactSecrets((err as Error)?.message ?? String(err))?.slice(0, 500) ??
      'Unknown error';
    if (event.attempts >= maxAttempts) {
      this.logger.error(
        `Courier webhook event ${event.id} (${event.courier}) DEAD after ${event.attempts} attempts [${event.correlationId}]: ${message}`,
      );
      await this.markDead(
        event,
        WebhookAttemptOutcome.PROCESSING_ERROR,
        WebhookAttemptStage.PROCESSING,
        500,
        message,
        meta,
        startedAt,
      );
      return;
    }
    const backoff = courierWebhookRetryBackoffMs(event.attempts);
    this.logger.warn(
      `Courier webhook event ${event.id} (${event.courier}) attempt ${event.attempts} failed, retry in ${backoff}ms [${event.correlationId}]: ${message}`,
    );
    await this.updateEvent(event.id, {
      status: 'PENDING',
      nextAttemptAt: new Date(Date.now() + backoff),
      lockedAt: null,
      lockedBy: null,
      lastError: message,
    });
    // Attempt row stays open until a final outcome (success or DEAD).
  }

  private async markDead(
    event: ClaimedCourierWebhookEvent,
    outcome: WebhookAttemptOutcome,
    failureStage: WebhookAttemptStage,
    responseStatus: number,
    message: string | undefined,
    meta: Record<string, string | undefined>,
    startedAt: number,
  ): Promise<void> {
    await this.updateEvent(event.id, {
      status: 'DEAD',
      processedAt: new Date(),
      lockedAt: null,
      lockedBy: null,
      lastError: message ?? null,
    });
    await this.completeAttempt(event, {
      responseStatus,
      outcome,
      failureStage,
      authResult: event.authResult,
      ...meta,
      message,
      durationMs: Date.now() - startedAt,
    });
  }

  private async updateEvent(
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const dual = courierDrizzleWebhookConsumer(this.database, this.flags);
    try {
      if (dual) {
        await dual.repository.updateEvent(dual.tenantId, id, data);
        return;
      }
      await (this.prisma as any).courierWebhookEvent.update({
        where: { id },
        data,
      });
    } catch (err) {
      // Row stays PROCESSING and is reclaimed after the stale-lock
      // timeout; handlers are replay-safe. Never crash the batch.
      this.logger.error(
        `Courier webhook event ${id} update failed: ${(err as Error)?.message?.slice(0, 300)}`,
      );
    }
  }

  private async completeAttempt(
    event: ClaimedCourierWebhookEvent,
    params: Parameters<WebhookAttemptService['completeAttempt']>[1],
  ): Promise<void> {
    if (!event.attemptId) return;
    try {
      await this.attempts.completeAttempt(event.attemptId, params);
    } catch (err) {
      this.logger.warn(
        `Courier webhook attempt completion failed for event ${event.id}: ${(err as Error)?.message?.slice(0, 200)}`,
      );
    }
  }

  private async sweepProcessed(): Promise<void> {
    const dual = courierDrizzleWebhookConsumer(this.database, this.flags);
    try {
      const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60_000);
      const result = dual
        ? { count: await dual.repository.sweepProcessed(dual.tenantId, cutoff) }
        : await (this.prisma as any).courierWebhookEvent.deleteMany({
            where: { status: 'PROCESSED', processedAt: { lt: cutoff } },
          });
      if (result?.count > 0) {
        this.logger.log(
          `Courier webhook ledger sweep: removed ${result.count} PROCESSED events older than ${RETENTION_DAYS} days`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Courier webhook ledger sweep failed: ${(err as Error)?.message?.slice(0, 200)}`,
      );
    }
  }
}
