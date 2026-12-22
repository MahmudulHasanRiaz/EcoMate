import { Inject, Logger, Optional } from '@nestjs/common';
import { Processor } from '@nestjs/bullmq';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { TenantWorkerHost } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { TenantFeatureFlagsService } from '../feature-flags/tenant-feature-flags.service';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';
import {
  ORDER_SMS_FEATURE,
  ORDER_SMS_QUEUE,
  type OrderSmsJob,
} from './order-sms.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { OrderSmsExactlyOnceDrizzleRepository } from './order-sms-exactly-once-drizzle.repository';
import {
  SMS_OUTBOX_MAX_AGE_MS,
  SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS,
  SmsGatewayCircuitBreaker,
  smsWakeJitterMs,
} from './sms-gateway-circuit';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

interface RelayResult {
  sent: boolean;
  reason?:
    | 'sms_balance_exhausted'
    | 'saas_sms_disabled'
    | 'tenant_suspended'
    | 'platform_sms_unconfigured'
    | 'invalid_number'
    | 'invalid_message'
    | 'duplicate_reference'
    | 'send_failed';
  remaining: number;
  segments: number;
  messageId?: string;
  duplicate?: boolean;
  refunded?: boolean;
}

/**
 * Sends one queued order SMS through the platform relay
 * (POST /internal/tenant-sms/send — the tenant order-SMS path on the
 * shared gateway, separate rate bucket from auth OTP; the backend never
 * sees gateway credentials and the tenant SMS balance is consumed per
 * segment, idempotently on `reference`). The reference is the log id
 * (platform namespaces it `order-sms:` in the ledger).
 *
 * Honest log settling: the OrderSmsLog row is the record of truth.
 *  - relay sent        -> status 'sent', providerMessageId, segments and
 *                         costUnits from the relay response (authoritative
 *                         over the enqueue-time estimate), remaining
 *                         balance snapshot, raw provider response stored.
 *  - relay refused     -> status 'failed' with the machine reason; NOT
 *                         retried when retrying cannot help (balance,
 *                         disabled, suspended, unconfigured).
 *  - relay duplicate_reference -> this reference was already consumed
 *                         and sent (e.g. an earlier attempt's response
 *                         was lost); settle 'sent' — never re-send.
 *  - relay send_failed -> segments were REFUNDED, so the consumed
 *                         reference can never send again (reusing it
 *                         would read as duplicate_reference); a retry
 *                         must use a NEW reference (attempt suffix).
 *                         Row stays 'queued' in the outbox until the
 *                         gateway recovers (circuit breaker + delayed
 *                         job, see sms-gateway-circuit.ts); it only
 *                         settles 'failed' at the 24h outbox expiry or
 *                         the transient-attempt hard cap. Never marked
 *                         'sent' on hope.
 *                         If the refund itself failed (refunded:false)
 *                         there is no safe retry — settle 'failed' for
 *                         the operator adjustment path instead of
 *                         double-charging under a fresh reference.
 *  - platform unreachable / 5xx / 429 -> transient, retry with backoff
 *    under the SAME reference: if the request did land, the retry reads
 *    duplicate_reference and settles sent without a second charge. The
 *    reference in flight is recorded in the log row's error text
 *    (`(ref=...)`) so a transient retry after a send_failed reuses the
 *    fresh attempt reference, not the refunded original.
 */
@Processor(ORDER_SMS_QUEUE)
export class OrderSmsProcessor extends TenantWorkerHost<OrderSmsJob> {
  private readonly logger = new Logger(OrderSmsProcessor.name);

  /**
   * Gateway circuit breaker for this worker process. While it is
   * open, queued jobs re-delay WITHOUT calling the relay and without
   * burning a send attempt; one leased probe tests recovery.
   */
  private readonly circuit = new SmsGatewayCircuitBreaker();

  private readonly drizzleExactlyOnce?: OrderSmsExactlyOnceDrizzleRepository;

  private readonly db: LaneDPinnedClient;

  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: TenantFeatureFlagsService,
    @Optional() tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {

    super(tenantRegistry);
    this.db = laneDPinned(database, prisma);
    this.drizzleExactlyOnce = database
      ? new OrderSmsExactlyOnceDrizzleRepository(database)
      : undefined;
  }

  /** Packet29-E 'order-sms.exactly-once' (flag OFF default). */
  private exactlyOnce(
    tenantId: string,
  ): OrderSmsExactlyOnceDrizzleRepository {
    
    if (!this.drizzleExactlyOnce) {
      throw new Error(
        'Closure "order-sms.exactly-once" is enabled but DatabaseService ' +
          'is not wired into OrderSmsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return this.drizzleExactlyOnce;
  }

  protected async handle(job: Job<OrderSmsJob>): Promise<void> {
    const tenantId = job.data.tenantId;
    const exactlyOnce = this.exactlyOnce(tenantId);
    const loaded = (await exactlyOnce.loadForSend(tenantId, job.data.logId));
    const log = loaded
      ? loaded.log
      : await this.db.orderSmsLog.findFirst({
          where: { id: job.data.logId },
        });
    if (!log) {
      throw new UnrecoverableError(
        `order_sms_log_missing: ${job.data.logId}`,
      );
    }
    if (log.status === 'sent' || log.status === 'failed') return; // settled

    // Real send attempts live on the outbox row (delayed re-queues do
    // not count); job.attemptsMade is only a fallback for rows loaded
    // without the column.
    const attempts =
      ((log as { attempts?: number }).attempts ?? job.attemptsMade ?? 0) + 1;

    // Feature revoked between enqueue and send: do not spend balance.
    if (!this.featureFlags.canUse(ORDER_SMS_FEATURE)) {
      await this.settleFailed(tenantId, exactlyOnce, log.id, attempts, 'feature_disabled: order SMS entitlement no longer active');
      throw new UnrecoverableError('feature_disabled');
    }

    // Transition-row proof: when the hook fired inside a caller
    // transaction, the row only exists if that transaction committed.
    if (log.transitionId) {
      const transition = loaded
        ? loaded.transitionExists
          ? { id: log.transitionId }
          : null
        : await this.db.orderStatusTransition.findFirst({
            where: { id: log.transitionId },
            select: { id: true },
          });
      if (!transition) {
        await this.settleFailed(
          tenantId, exactlyOnce, log.id,
          attempts,
          'transition_not_committed: order status change did not commit',
        );
        throw new UnrecoverableError('transition_not_committed');
      }
    }

    // Outbox expiry: an order SMS still queued after 24h is stale;
    // settle it honestly instead of sending it a day late. This is
    // also the hard stop that makes an endless retry loop impossible.
    const createdAt = (log as { createdAt?: Date | string }).createdAt;
    const queuedSince = createdAt ? new Date(createdAt).getTime() : NaN;
    if (
      Number.isFinite(queuedSince) &&
      Date.now() - queuedSince > SMS_OUTBOX_MAX_AGE_MS
    ) {
      await this.settleFailed(
        tenantId, exactlyOnce, log.id,
        attempts - 1,
        'gateway_unavailable_expired: SMS stayed queued over 24h (gateway unavailable); not sent',
      );
      throw new UnrecoverableError('gateway_unavailable_expired');
    }

    // Circuit gate: gateway known-down means this job must not call
    // the relay at all. It re-delays to the next probe time (plus a
    // per-row stagger) with its attempt count untouched.
    const gate = this.circuit.acquire(Date.now());
    if (!gate.allowed) {
      return await this.defer(
        job,
        gate.retryAt + smsWakeJitterMs(log.id),
        'gateway_circuit_open',
      );
    }

    const prevRef = /\(ref=([^)]+)\)/.exec(log.error ?? '')?.[1];
    const reference = log.error?.startsWith('send_failed')
      ? `${log.id}:a${attempts}`
      : (prevRef ?? log.id);

    let result: RelayResult;
    try {
      result = await this.sendViaRelay({
        tenantId,
        to: log.recipient,
        message: log.message,
        reference,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return await this.deferTransient(
        job, tenantId, exactlyOnce, log.id, attempts, gate.probe,
        `platform_unavailable: ${message}; queued for automatic retry when the gateway recovers (ref=${reference})`,
      );
    }

    if (result.sent || result.reason === 'duplicate_reference') {
      this.circuit.onReachable();
      {
        await exactlyOnce.settleSent(tenantId, log.id, {
          attempts,
          segments: result.segments,
          providerMessageId: result.messageId ?? null,
          providerResponse: result,
          remainingBalanceAfter: result.remaining,
        });
      }
      this.logger.log(
        `Order SMS sent for order ${log.displayId ?? log.orderId} (${log.eventType}, ${result.segments} segment(s), ${result.remaining} left)`,
      );
      return;
    }

    const reason = result.reason ?? 'send_failed';
    if (reason === 'send_failed') {
      if (result.refunded === false) {
        // Consume kept, no refund: a fresh-reference retry would charge
        // twice. Settle failed; operator adjustment covers the charge.
        await this.settleFailed(
          tenantId, exactlyOnce, log.id,
          attempts,
          `send_failed: platform gateway failed and refund did not complete (ref=${reference})`,
          result,
        );
        throw new UnrecoverableError('send_failed_refund_incomplete');
      }
      // Refunded: retry under a NEW reference (attempt suffix, derived
      // from the send_failed marker + ref recorded here), but only
      // when the circuit lets a probe through — never in a tight
      // loop against a down gateway.
      return await this.deferTransient(
        job, tenantId, exactlyOnce, log.id, attempts, gate.probe,
        `send_failed: platform gateway failed; segments refunded, queued for automatic retry when the gateway recovers (ref=${reference})`,
        result,
      );
    }

    // Non-retryable refusals: the relay answered, so the gateway path
    // is reachable — close the circuit for the rest of the queue —
    // then settle failed with the exact reason.
    this.circuit.onReachable();
    await this.settleFailed(tenantId, exactlyOnce, log.id, attempts, reason, result);
    throw new UnrecoverableError(reason);
  }

  /**
   * Transient gateway failure: keep the row 'queued' in the outbox,
   * feed the circuit breaker, and delay this job until it may try
   * again. Only the hard caps (24h age handled at load, transient
   * attempt ceiling here) may settle it 'failed'. Always throws:
   * DelayedError after a successful moveToDelayed, UnrecoverableError
   * when a hard cap settles the row.
   */
  private async deferTransient(
    job: Job<OrderSmsJob>,
    tenantId: string,
    exactlyOnce: OrderSmsExactlyOnceDrizzleRepository | null,
    logId: string,
    attempts: number,
    wasProbe: boolean,
    error: string,
    providerResponse?: RelayResult,
  ): Promise<never> {
    const { open, retryAt } = this.circuit.onTransientFailure(
      Date.now(),
      wasProbe,
    );
    if (attempts >= SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS) {
      await this.settleFailed(
        tenantId, exactlyOnce, logId, attempts,
        `${error}; transient attempt cap reached, not retried again`,
        providerResponse,
      );
      throw new UnrecoverableError('gateway_unavailable_attempt_cap');
    }
    await this.recordAttempt(
      tenantId, exactlyOnce, logId, attempts, error, providerResponse,
    );
    this.logger.warn(
      `Order SMS queued for automatic retry (gateway ${open ? 'circuit open' : 'transient failure'}, next try ${new Date(retryAt).toISOString()})`,
    );
    return await this.defer(job, retryAt + smsWakeJitterMs(logId), 'gateway_unavailable');
  }

  /**
   * Delay this job without burning a BullMQ attempt. Falls back to a
   * plain throw (BullMQ backoff) only if the job object cannot delay.
   */
  private async defer(
    job: Job<OrderSmsJob>,
    retryAt: number,
    reason: string,
  ): Promise<never> {
    const moveToDelayed = (
      job as { moveToDelayed?: (ts: number, token?: string) => Promise<void> }
    ).moveToDelayed;
    if (typeof moveToDelayed === 'function') {
      await moveToDelayed.call(job, Math.max(retryAt, Date.now() + 1000), job.token);
      throw new DelayedError(`${reason}: queued until gateway recovers`);
    }
    throw new Error(`${reason}: queued until gateway recovers`);
  }

  private async recordAttempt(
    tenantId: string,
    exactlyOnce: OrderSmsExactlyOnceDrizzleRepository | null,
    logId: string,
    attempts: number,
    error: string,
    providerResponse?: RelayResult,
  ): Promise<void> {
    if (exactlyOnce) {
      await exactlyOnce.recordAttempt(tenantId, logId, {
        attempts,
        error,
        ...(providerResponse ? { providerResponse } : {}),
      });
      return;
    }
    await this.db.orderSmsLog.update({
      where: { id: logId },
      data: {
        attempts,
        error,
        ...(providerResponse
          ? { providerResponse: providerResponse as never }
          : {}),
      },
    });
  }

  private async settleFailed(
    tenantId: string,
    exactlyOnce: OrderSmsExactlyOnceDrizzleRepository | null,
    logId: string,
    attempts: number,
    error: string,
    providerResponse?: RelayResult,
  ): Promise<void> {
    if (exactlyOnce) {
      await exactlyOnce.settleFailed(tenantId, logId, {
        attempts,
        error,
        ...(providerResponse
          ? { providerResponse: providerResponse as never }
          : {}),
      });
      return;
    }
    await this.db.orderSmsLog.update({
      where: { id: logId },
      data: {
        status: 'failed',
        attempts,
        error,
        failedAt: new Date(),
        ...(providerResponse
          ? {
              providerResponse: providerResponse as never,
              remainingBalanceAfter: providerResponse.remaining,
              // Segments the relay reports: for balance-exhausted this is
              // what WOULD have been consumed; costUnits stays 0 because
              // nothing was charged on a refusal.
              segments: providerResponse.segments,
              costUnits: 0,
            }
          : {}),
      },
    });
  }

  private async sendViaRelay(input: {
    tenantId: string;
    to: string;
    message: string;
    reference: string;
  }): Promise<RelayResult> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) {
      throw new Error(
        'platform SMS relay is not configured (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)',
      );
    }
    const res = await fetch(`${base}/internal/tenant-sms/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-platform-service-token': secret,
        ...correlationHeaders(),
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      // 429 (tenant-SMS rate bucket) and 5xx are transient for BullMQ.
      throw new Error(`relay HTTP ${res.status}`);
    }
    const body: unknown = await res.json().catch(() => null);
    if (
      !body ||
      typeof body !== 'object' ||
      typeof (body as Record<string, unknown>)['sent'] !== 'boolean'
    ) {
      throw new Error('relay returned a malformed response');
    }
    return body as RelayResult;
  }
}
