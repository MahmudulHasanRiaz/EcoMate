// ── Courier Settlement ↔ Accounting bridge (PRD §4, §5, §8.2, §16).
//
// Finalization posts ONE balanced journal (J1) and links it to the invoice.
// Corrections post compensating journals (J2..Jn) built from declared deltas.
// A J1 that already exists is adopted, never duplicated (repair idempotency).

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AccountingService } from '../accounting/accounting.service';
import { CourierSettlementSettingsService } from './courier-settlement-settings.service';
import { AccountingPostError, type Counterpart } from './accounting/courier-accounting';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { courierSettlementAccountingPostingDrizzle } from './courier-settlement-money-drizzle.repository';

export { AccountingPostError };
import { dhakaDateParts } from '../common/utils/dhaka-time';

export interface PostFinalizationInput {
  invoiceId: string;
  gross: number;
  charges: number;
  net: number;
  entryDate: Date;
  referenceNo: string;
  description: string;
  actor?: string | null;
}

export interface PostCorrectionInput {
  invoiceId: string;
  deltaG: number;
  deltaC: number;
  deltaN: number;
  counterpart?: Counterpart | null;
  entryDate: Date;
  referenceNo: string;
  description: string;
  actor?: string | null;
}

export interface AccountingPostResult {
  journalEntryId: string;
  adopted: boolean;
}


@Injectable()
export class CourierSettlementAccountingService {
  private readonly logger = new Logger(CourierSettlementAccountingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingService,
    private readonly settings: CourierSettlementSettingsService,
    // Packet23-C 'courier-settlement.accounting-posting' (flag OFF).
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  private money() {
    return courierSettlementAccountingPostingDrizzle(
      this.database,
      this.flags,
    );
  }

  async isEnabled(): Promise<boolean> {
    return this.settings.isAccountingEnabled();
  }

  /**
   * Post the finalization entry (J1). Idempotent: if the invoice already has a
   * linked journal, it is adopted. Caller must already have set
   * `journalEntryId` to null before calling so the unique constraint is free.
   */
  async postFinalization(input: PostFinalizationInput): Promise<AccountingPostResult> {
    const money = this.money();
    return money.repository.postFinalization(money.tenantId, input);
  }

  /** Post a compensating correction entry; returns the journal id. */
  async postCorrection(input: PostCorrectionInput): Promise<AccountingPostResult> {
    const money = this.money();
    return money.repository.postCorrection(money.tenantId, input);
  }

  /** Record a failure without throwing past the caller (state machine honesty). */
  async markFailure(invoiceId: string, message: string, actor?: string | null): Promise<void> {
    const money = this.money();
    {
      return money.repository.markFailure(money.tenantId, invoiceId, message, actor);
    }
  }

  

  /** Dhaka-date attribution for the compensating entry (§14.4). */
  dhakaEntryDate(d: Date = new Date()): Date {
    const { year, month, day } = dhakaDateParts(d);
    return new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  }
}