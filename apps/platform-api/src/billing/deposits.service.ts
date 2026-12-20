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
import { listDepositsForConsole as listDepositRowsForConsole, listDepositsForTenant as listDepositRowsForTenant, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { rejectDepositWholeOpRow, requestDepositWholeOpRow, runBillingWrite } from './billing.writes.drizzle';
import { approveDepositWholeOpRow, runBillingMoney } from './billing.money.drizzle';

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

  async listForConsole(status?: string, actor?: BillingActor) {
    if (status && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException(`Unknown deposit status "${status}"`);
    }
    return withBillingRead(this.readDeps(), actor, 'depositsForConsole', (tx) =>
      listDepositRowsForConsole(tx, status),
    );
  }

  async listForTenant(tenantId: string, actor?: BillingActor) {
    return withBillingRead(this.readDeps(), actor, 'depositsForTenant', (tx) =>
      listDepositRowsForTenant(tx, tenantId),
    );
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
    if ((decision === 'APPROVED')) {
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
    if ((decision === 'REJECTED')) {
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
    throw new BadRequestException('Unknown deposit decision');
  }
}
