import { Inject, Logger, Optional } from '@nestjs/common';
import { Processor } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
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
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { OrderSmsExactlyOnceDrizzleRepository } from './order-sms-exactly-once-drizzle.repository';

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
 *                         Row stays 'queued' until attempts run out,
 *                         then 'failed'. Never marked 'sent' on hope.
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

  private readonly drizzleExactlyOnce?: OrderSmsExactlyOnceDrizzleRepository;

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
    this.drizzleExactlyOnce = database
      ? new OrderSmsExactlyOnceDrizzleRepository(database)
      : undefined;
  }

  /** Packet29-E 'order-sms.exactly-once' (flag OFF default). */
  private exactlyOnce(
    tenantId: string,
  ): OrderSmsExactlyOnceDrizzleRepository | null {
    if (
      !this.flags?.isClosureEnabled(
        'order-sms.exactly-once' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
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
    const loaded = exactlyOnce
      ? await exactlyOnce.loadForSend(tenantId, job.data.logId)
      : null;
    const log = loaded
      ? loaded.log
      : await this.prisma.orderSmsLog.findFirst({
          where: { id: job.data.logId },
        });
    if (!log) {
      throw new UnrecoverableError(
        `order_sms_log_missing: ${job.data.logId}`,
      );
    }
    if (log.status === 'sent' || log.status === 'failed') return; // settled

    const attempts = (job.attemptsMade ?? 0) + 1;
    const maxAttempts = job.opts?.attempts ?? 3;
    const lastAttempt = attempts >= maxAttempts;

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
        : await this.prisma.orderStatusTransition.findFirst({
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
      if (lastAttempt) {
        await this.settleFailed(tenantId, exactlyOnce, log.id, attempts, `platform_unavailable: ${message} (ref=${reference})`);
      } else {
        await this.recordAttempt(tenantId, exactlyOnce, log.id, attempts, `platform_unavailable: ${message} (ref=${reference})`);
      }
      throw new Error(`platform_unavailable: ${message}`);
    }

    if (result.sent || result.reason === 'duplicate_reference') {
      if (exactlyOnce) {
        await exactlyOnce.settleSent(tenantId, log.id, {
          attempts,
          segments: result.segments,
          providerMessageId: result.messageId ?? null,
          providerResponse: result,
          remainingBalanceAfter: result.remaining,
        });
      } else await this.prisma.orderSmsLog.update({
        where: { id: log.id },
        data: {
          status: 'sent',
          attempts,
          segments: result.segments,
          costUnits: result.segments,
          providerMessageId: result.messageId ?? null,
          providerResponse: result as never,
          remainingBalanceAfter: result.remaining,
          error: null,
          sentAt: new Date(),
        },
      });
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
      // from the send_failed marker + ref recorded here).
      if (lastAttempt) {
        await this.settleFailed(
          tenantId, exactlyOnce, log.id,
          attempts,
          `send_failed: platform gateway failed after balance consume; segments refunded (ref=${reference})`,
          result,
        );
      } else {
        await this.recordAttempt(tenantId, exactlyOnce, log.id, attempts, `send_failed: retrying (ref=${reference})`, result);
      }
      throw new Error('tenant_sms_send_failed: retrying');
    }

    // Non-retryable refusals: settle failed with the exact reason.
    await this.settleFailed(tenantId, exactlyOnce, log.id, attempts, reason, result);
    throw new UnrecoverableError(reason);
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
    await this.prisma.orderSmsLog.update({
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
    await this.prisma.orderSmsLog.update({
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
