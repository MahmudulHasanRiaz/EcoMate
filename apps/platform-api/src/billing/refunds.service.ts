import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';

import { SettingsService } from '../settings/settings.service';
import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import { listRefundsForConsole as listRefundRowsForConsole, listRefundsForTenant as listRefundRowsForTenant, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { rejectRefundWholeOpRow, requestRefundWholeOpRow, runBillingWrite } from './billing.writes.drizzle';
import { approveRefundWholeOpRow, runBillingMoney } from './billing.money.drizzle';

/**
 * Refund requests (G7/G8): early termination of a multi-year prepaid
 * commitment is NO REFUND by default. IF a refund policy + period is
 * ever configured (console settings), a refund request goes through
 * OPERATOR REVIEW — verify, then approve or reject. An approval
 * creates an OPEN CREDIT NOTE for the amount (future invoices draw
 * from it); it never moves money out directly. A rejection records
 * the reason. Refunds are decided one at a time: a second PENDING
 * request for the same subscription is a 409.
 */
function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Money is 2dp: 10.999 must never silently store/round to 11.00. */
function hasMoneyPrecision(value: number): boolean {
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-9;
}

@Injectable()
export class RefundService {
  constructor(
    
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb,  };
  }

  async requestRefund(
    tenantId: string,
    input: {
      subscriptionId?: string;
      invoiceId?: string;
      amount: number;
      reason: string;
    },
  ) {
    const policy = this.settings.getBillingSettings().refundPolicy;
    if (!policy.enabled) {
      throw new BadRequestException(
        'Refunds are not available: prepaid commitments are non-refundable by default (G7/G8)',
      );
    }
    if (!input.reason?.trim()) {
      throw new BadRequestException('A refund reason is required');
    }
    if (
      typeof input.amount !== 'number' ||
      !Number.isFinite(input.amount) ||
      input.amount <= 0 ||
      !hasMoneyPrecision(input.amount)
    ) {
      throw new BadRequestException(
        'Refund amount must be a positive amount with at most 2 decimal places',
      );
    }
    // Packet51-E whole-op: subscription + invoice FOR UPDATE,
    // exact amountText shared by cap check, row and D1 audit in
    // one tx (fail-closed); exactly one PENDING per subscription,
    // no raw-float audit amount. Prisma leg below unchanged.
    const { request } = await runBillingWrite(
      this.readDeps(),
      { systemJob: 'billing.refund-request' },
      (result) => ({
        tenantId,
        action: 'billing.refund.requested',
        entity: 'RefundRequest',
        entityId: result.request.id,
        after: { amount: result.amountText, reason: input.reason.trim() },
      }),
      (tx) => requestRefundWholeOpRow(tx, tenantId, input),
    );
    return request;
  }

  async listForConsole(status?: string, actor?: BillingActor) {
    if (status && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException(`Unknown refund status "${status}"`);
    }
    return withBillingRead(this.readDeps(), actor, 'refundsForConsole', (tx) =>
      listRefundRowsForConsole(tx, status),
    );
  }

  async listForTenant(tenantId: string, actor?: BillingActor) {
    return withBillingRead(this.readDeps(), actor, 'refundsForTenant', (tx) =>
      listRefundRowsForTenant(tx, tenantId),
    );
  }

  /**
   * Operator review — approve: the amount becomes an open credit note
   * (never a direct payout). Reject: the reason is recorded.
   */
  async review(
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    reviewerId?: string,
    rejectionReason?: string,
    actor?: BillingActor,
  ) {
    // APPROVED mints open credit — billing.money dual-path (P6-A).
    // REJECTED is a conditional claim only — billing.writes.
    if ((decision === 'APPROVED')) {
      // Packet62-E whole-op: refund FOR UPDATE narrowed cols (no
      // reason/subscription/invoice), exact amountText
      // row=credit-note=audit before/after in one tx
      // (fail-closed). Prisma leg below unchanged.
      const { request, creditNote } = await runBillingMoney(
        this.readDeps(),
        { actor },
        (result) => ({
          tenantId: result.request.tenantId,
          action: 'billing.refund.approved',
          entity: 'RefundRequest',
          entityId: id,
          before: {
            status: 'PENDING',
            amount: result.amountText,
            currency: result.currency,
          },
          after: {
            status: 'APPROVED',
            amount: result.amountText,
            currency: result.currency,
            creditNoteId: result.creditNote.id,
          },
        }),
        (tx) => approveRefundWholeOpRow(tx, id, reviewerId),
      );
      return { request, creditNote };
    }
    if ((decision === 'REJECTED')) {
      // Packet58-E whole-op: refund FOR UPDATE narrowed cols (no
      // reason/subscription/invoice), exact amountText row=audit
      // before/after in one tx (fail-closed). Prisma leg below
      // unchanged.
      const { request: decided } = await runBillingWrite(
        this.readDeps(),
        { actor },
        (result) => ({
          tenantId: result.request.tenantId,
          action: 'billing.refund.rejected',
          entity: 'RefundRequest',
          entityId: id,
          before: {
            status: 'PENDING',
            amount: result.amountText,
            currency: result.currency,
          },
          after: {
            status: 'REJECTED',
            rejectionReason: rejectionReason!.trim(),
            amount: result.amountText,
            currency: result.currency,
          },
        }),
        (tx) => rejectRefundWholeOpRow(tx, id, reviewerId, rejectionReason),
      );
      return { request: decided, creditNote: null };
    }
    throw new BadRequestException('Unknown refund decision');
  }
}
