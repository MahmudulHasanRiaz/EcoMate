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
  listDepositsForConsole as listDepositRowsForConsole,
  listDepositsForTenant as listDepositRowsForTenant,
  withBillingRead,
  type BillingActor,
  type BillingReadDeps,
} from './billing.drizzle';
import {
  billingWritesEnabled,
  rejectDepositWholeOpRow,
  requestDepositWholeOpRow,
  runBillingWrite,
} from './billing.writes.drizzle';
import {
  approveDepositWholeOpRow,
  billingMoneyEnabled,
  runBillingMoney,
} from './billing.money.drizzle';

/**
 * Flexible deposits (G12): NO fixed mandatory ৳2,000 PAYG deposit —
 * the tenant deposits ANY amount they want (flexible wallet top-up);
 * the MINIMUM deposit is CONFIGURABLE (the ৳2,000 seed is the
 * suggested default-minimum, changeable in console settings).
 *
 * A deposit is a manual payment: the tenant submits the amount +
 * payment proof, the operator reviews, and approval turns the amount
 * into OPEN CREDIT (a CreditNote with no invoice applied) that future
 * invoices draw from automatically. Rejection records the reason.
 */
@Injectable()
export class DepositService {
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

  async requestDeposit(
    tenantId: string,
    input: { amount: number; methodId?: string; transactionId?: string },
  ) {
    const min = this.settings.getBillingSettings().minDepositBdt;
    if (
      typeof input.amount !== 'number' ||
      !Number.isFinite(input.amount) ||
      input.amount < min ||
      Math.abs(input.amount * 100 - Math.round(input.amount * 100)) >= 1e-9
    ) {
      throw new BadRequestException(
        `Deposit amount must be at least ৳${min.toLocaleString('en-US')} with at most 2 decimal places`,
      );
    }
    // Packet52-E whole-op: payment method FOR UPDATE, exact
    // amountText shared by minimum check, row and D1 audit in
    // one tx (fail-closed); no raw-float audit amount. Prisma
    // leg below unchanged.
    if (billingWritesEnabled(this.readDeps())) {
      const { deposit } = await runBillingWrite(
        this.readDeps(),
        { systemJob: 'billing.deposit-request' },
        (result) => ({
          tenantId,
          action: 'billing.deposit.requested',
          entity: 'PrepaidDeposit',
          entityId: result.deposit.id,
          after: { amount: result.amountText },
        }),
        (tx) => requestDepositWholeOpRow(tx, tenantId, input, min),
      );
      return deposit;
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (input.methodId) {
      const method = await this.prisma.paymentMethod.findUnique({
        where: { id: input.methodId },
        select: { id: true, isActive: true, visibility: true },
      });
      if (!method || !method.isActive || method.visibility === 'ADMIN_ONLY') {
        throw new BadRequestException('Payment method not found or inactive');
      }
    }
    const deposit = await this.prisma.prepaidDeposit.create({
      data: {
        tenantId,
        amount: input.amount,
        currency: 'BDT',
        methodId: input.methodId ?? null,
        transactionId: input.transactionId ?? null,
        status: 'PENDING',
      },
    });
    await this.audit.record({
      tenantId,
      action: 'billing.deposit.requested',
      entity: 'PrepaidDeposit',
      entityId: deposit.id,
      after: { amount: input.amount },
    });
    return deposit;
  }

  async listForConsole(status?: string, actor?: BillingActor) {
    if (status && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException(`Unknown deposit status "${status}"`);
    }
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'depositsForConsole', (tx) =>
        listDepositRowsForConsole(tx, status),
      );
    }
    return this.prisma.prepaidDeposit.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async listForTenant(tenantId: string, actor?: BillingActor) {
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'depositsForTenant', (tx) =>
        listDepositRowsForTenant(tx, tenantId),
      );
    }
    return this.prisma.prepaidDeposit.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  /**
   * Operator review — approve: the amount becomes an open credit note
   * (the deposit IS the wallet top-up). Reject: the reason is recorded.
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
      // Packet61-E whole-op: deposit FOR UPDATE narrowed cols (no
      // transactionId), exact amountText row=credit-note=audit
      // before/after in one tx (fail-closed). Prisma leg below
      // unchanged.
      const { deposit, creditNote } = await runBillingMoney(
        this.readDeps(),
        { actor },
        (result) => ({
          tenantId: result.deposit.tenantId,
          action: 'billing.deposit.approved',
          entity: 'PrepaidDeposit',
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
        (tx) => approveDepositWholeOpRow(tx, id, reviewerId),
      );
      return { deposit, creditNote };
    }
    if (decision === 'REJECTED' && billingWritesEnabled(this.readDeps())) {
      // Packet57-E whole-op: deposit FOR UPDATE narrowed cols (no
      // transactionId), exact amountText row=audit before/after
      // in one tx (fail-closed). Prisma leg below unchanged.
      const { deposit: decided } = await runBillingWrite(
        this.readDeps(),
        { actor },
        (result) => ({
          tenantId: result.deposit.tenantId,
          action: 'billing.deposit.rejected',
          entity: 'PrepaidDeposit',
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
        (tx) => rejectDepositWholeOpRow(tx, id, reviewerId, rejectionReason),
      );
      return { deposit: decided, creditNote: null };
    }
    const deposit = await this.prisma.prepaidDeposit.findUnique({
      where: { id },
    });
    if (!deposit) throw new NotFoundException('Deposit not found');
    if (deposit.status !== 'PENDING') {
      throw new ConflictException('This deposit has already been decided');
    }
    if (decision === 'REJECTED' && !rejectionReason?.trim()) {
      throw new BadRequestException('A rejection reason is required');
    }
    // Claim + credit in ONE transaction: the status-guarded updateMany
    // is the authority, so two concurrent approvals (or a crash/retry
    // between credit creation and the status flip) can never mint two
    // credit notes for one deposit. The pre-read above only supplies
    // the 404 and the amount; it decides nothing.
    const { decided, note } = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.prepaidDeposit.updateMany({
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
        throw new ConflictException('This deposit has already been decided');
      }
      const note =
        decision === 'APPROVED'
          ? await tx.creditNote.create({
              data: {
                tenantId: deposit.tenantId,
                amount: deposit.amount,
                currency: deposit.currency,
                reason: `Flexible deposit approved (${deposit.id})`,
                appliedInvoiceId: null,
              },
            })
          : null;
      if (note) {
        await tx.prepaidDeposit.update({
          where: { id },
          data: { creditNoteId: note.id },
        });
      }
      const decided = await tx.prepaidDeposit.findUnique({ where: { id } });
      return { decided, note };
    });
    if (decision === 'APPROVED') {
      await this.audit.record({
        actorId: reviewerId,
        tenantId: deposit.tenantId,
        action: 'billing.deposit.approved',
        entity: 'PrepaidDeposit',
        entityId: id,
        after: { amount: Number(deposit.amount), creditNoteId: note!.id },
      });
      return { deposit: decided, creditNote: note };
    }
    await this.audit.record({
      actorId: reviewerId,
      tenantId: deposit.tenantId,
      action: 'billing.deposit.rejected',
      entity: 'PrepaidDeposit',
      entityId: id,
      after: { rejectionReason: rejectionReason!.trim() },
    });
    return { deposit: decided, creditNote: null };
  }
}
