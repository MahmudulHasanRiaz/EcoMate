import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import {
  billingReadsEnabled,
  listRefundsForConsole as listRefundRowsForConsole,
  listRefundsForTenant as listRefundRowsForTenant,
  withBillingRead,
  type BillingActor,
  type BillingReadDeps,
} from './billing.drizzle';
import {
  billingWritesEnabled,
  rejectRefundWholeOpRow,
  requestRefundWholeOpRow,
  runBillingWrite,
} from './billing.writes.drizzle';
import {
  approveRefundWholeOpRow,
  billingMoneyEnabled,
  runBillingMoney,
} from './billing.money.drizzle';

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
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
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
    if (billingWritesEnabled(this.readDeps())) {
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
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (input.subscriptionId) {
      // The subscription must belong to THIS tenant — otherwise a refund
      // request could be pinned to another tenant's subscription.
      const subscription = await this.prisma.subscription.findUnique({
        where: { id: input.subscriptionId },
        select: { id: true, tenantId: true },
      });
      if (!subscription || subscription.tenantId !== tenantId) {
        throw new BadRequestException(
          'Subscription not found for this tenant',
        );
      }
      const pending = await this.prisma.refundRequest.findFirst({
        where: {
          subscriptionId: input.subscriptionId,
          status: 'PENDING',
        },
        select: { id: true },
      });
      if (pending) {
        throw new ConflictException(
          'This subscription already has a pending refund request',
        );
      }
    }
    if (input.invoiceId) {
      const invoice = await this.prisma.invoice.findUnique({
        where: { id: input.invoiceId },
        select: { id: true, tenantId: true, total: true },
      });
      if (!invoice || invoice.tenantId !== tenantId) {
        throw new BadRequestException('Invoice not found for this tenant');
      }
      // Cumulative cap: prior PENDING/APPROVED refunds against this
      // invoice already claim part of its total. Capping each request
      // alone let repeated approve→request cycles mint open credit
      // well past what the invoice ever collected.
      const prior = await this.prisma.refundRequest.findMany({
        where: {
          invoiceId: input.invoiceId,
          status: { in: ['PENDING', 'APPROVED'] },
        },
        select: { amount: true, status: true, invoiceId: true },
      });
      const claimed = round2(
        prior
          .filter(
            (r: any) =>
              r.invoiceId === input.invoiceId &&
              ['PENDING', 'APPROVED'].includes(r.status),
          )
          .reduce((sum: number, r: any) => sum + Number(r.amount), 0),
      );
      const remaining = round2(Number(invoice.total) - claimed);
      if (input.amount > remaining) {
        throw new BadRequestException(
          `Refund amount cannot exceed the invoice total less prior refunds (remaining refundable: ${remaining})`,
        );
      }
    }
    const request = await this.prisma.refundRequest.create({
      data: {
        tenantId,
        subscriptionId: input.subscriptionId ?? null,
        invoiceId: input.invoiceId ?? null,
        amount: input.amount,
        currency: 'BDT',
        reason: input.reason.trim(),
        status: 'PENDING',
      },
    });
    await this.audit.record({
      tenantId,
      action: 'billing.refund.requested',
      entity: 'RefundRequest',
      entityId: request.id,
      after: { amount: input.amount, reason: input.reason.trim() },
    });
    return request;
  }

  async listForConsole(status?: string, actor?: BillingActor) {
    if (status && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException(`Unknown refund status "${status}"`);
    }
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'refundsForConsole', (tx) =>
        listRefundRowsForConsole(tx, status),
      );
    }
    return this.prisma.refundRequest.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listForTenant(tenantId: string, actor?: BillingActor) {
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'refundsForTenant', (tx) =>
        listRefundRowsForTenant(tx, tenantId),
      );
    }
    return this.prisma.refundRequest.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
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
    if (decision === 'APPROVED' && billingMoneyEnabled(this.readDeps())) {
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
    if (decision === 'REJECTED' && billingWritesEnabled(this.readDeps())) {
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
    const request = await this.prisma.refundRequest.findUnique({
      where: { id },
    });
    if (!request) throw new NotFoundException('Refund request not found');
    if (request.status !== 'PENDING') {
      throw new ConflictException('This refund request has already been decided');
    }
    if (decision === 'REJECTED' && !rejectionReason?.trim()) {
      throw new BadRequestException('A rejection reason is required');
    }
    // Claim + credit in ONE transaction (same pattern as deposits):
    // the status-guarded updateMany is the authority, so two
    // concurrent approvals can never mint two credit notes for one
    // refund request.
    const { decided, note } = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.refundRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: decision,
          reviewedById: reviewerId ?? null,
          decidedAt: new Date(),
          ...(decision === 'REJECTED'
            ? { rejectionReason: rejectionReason!.trim() }
            : {}),
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException(
          'This refund request has already been decided',
        );
      }
      if (decision === 'APPROVED' && request.invoiceId) {
        // Re-check the cumulative cap inside the transaction: requests
        // created before the cap (or racing approvals) must not mint
        // credit past the invoice total. Throwing rolls the claim back.
        const invoice = await tx.invoice.findUnique({
          where: { id: request.invoiceId },
          select: { total: true },
        });
        if (invoice) {
          const others = await tx.refundRequest.findMany({
            where: { invoiceId: request.invoiceId, status: 'APPROVED' },
            select: { id: true, amount: true, status: true, invoiceId: true },
          });
          const approvedOthers = round2(
            others
              .filter(
                (r: any) =>
                  r.id !== id &&
                  r.invoiceId === request.invoiceId &&
                  r.status === 'APPROVED',
              )
              .reduce((sum: number, r: any) => sum + Number(r.amount), 0),
          );
          if (
            round2(approvedOthers + Number(request.amount)) >
            round2(Number(invoice.total))
          ) {
            throw new BadRequestException(
              'Approving this refund would exceed the invoice total less prior approved refunds',
            );
          }
        }
      }
      const note =
        decision === 'APPROVED'
          ? await tx.creditNote.create({
              data: {
                tenantId: request.tenantId,
                amount: request.amount,
                currency: request.currency,
                reason: `Refund approved (request ${request.id})`,
                appliedInvoiceId: null,
              },
            })
          : null;
      const decided = await tx.refundRequest.findUnique({ where: { id } });
      return { decided, note };
    });
    if (decision === 'APPROVED') {
      await this.audit.record({
        actorId: reviewerId,
        tenantId: request.tenantId,
        action: 'billing.refund.approved',
        entity: 'RefundRequest',
        entityId: id,
        after: { amount: Number(request.amount), creditNoteId: note!.id },
      });
      return { request: decided, creditNote: note };
    }
    await this.audit.record({
      actorId: reviewerId,
      tenantId: request.tenantId,
      action: 'billing.refund.rejected',
      entity: 'RefundRequest',
      entityId: id,
      after: { rejectionReason: rejectionReason!.trim() },
    });
    return { request: decided, creditNote: null };
  }
}
