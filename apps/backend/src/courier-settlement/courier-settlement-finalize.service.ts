// ── Finalization (§5, §6, §7, §14.2): CAS claim → atomic tx → accounting post.
//
// Exactly-once is enforced by a CAS state transition (count === 1) plus unique
// constraints. RED rules always block; YELLOW rules block until acknowledged
// when the setting is on. The snapshot is written inside the same transaction,
// so it always matches the finalized figures. Accounting posts AFTER the tx, and
// its failure is surfaced honestly (ACCOUNTING_FAILED + Repair) — never a
// misleading success state.

import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { CourierSettlementSettingsService } from './courier-settlement-settings.service';
import { CourierSettlementAccountingService } from './courier-settlement-accounting.service';
import { CourierSettlementCostService } from './cost-projection.service';

import { CourierSettlementActivityService } from './activity.service';
import { computeInvoiceTotals } from './snapshot.service';

import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { courierSettlementFinalizeDrizzle } from './courier-settlement-money-drizzle.repository';

const CLAIMABLE_STATES = ['READY_FOR_REVIEW', 'REVIEW_REQUIRED'] as const;

export interface FinalizeResult {
  invoiceId: string;
  state: string;
  accountingStatus: string;
  journalEntryId: string | null;
  totals: ReturnType<typeof computeInvoiceTotals>;
  warnings: string[];
  costWrites: number;
}

@Injectable()
export class CourierSettlementFinalizeService {
  private readonly logger = new Logger(CourierSettlementFinalizeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CourierSettlementSettingsService,
    private readonly accounting: CourierSettlementAccountingService,
    private readonly cost: CourierSettlementCostService,
    private readonly activity: CourierSettlementActivityService,
    // Packet23-C 'courier-settlement.finalize' money closure (flag OFF).
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  private money() {
    return courierSettlementFinalizeDrizzle(this.database, this.flags);
  }

  /** Reclaim a stale FINALIZING invoice (>15 min) — audited. */
  async reclaimStale(invoiceId: string, actor?: string | null): Promise<boolean> {
    const money = this.money();
    return money.repository.reclaimStale(money.tenantId, invoiceId, actor);
  }

  async finalize(invoiceId: string, actor?: string | null): Promise<FinalizeResult> {
    const money = this.money();
    return money.repository.finalize(money.tenantId, invoiceId, actor);
  }

  /**
   * Discard an invoice BEFORE finalization (§9/§15): permanent deletion.
   * The invoice row is hard-deleted; every invoice-scoped child (rows,
   * exceptions, adjustments, activities, snapshots — all onDelete: Cascade)
   * goes with it, so a discarded draft vanishes from every list, filter,
   * count, and the duplicate-file lookup. Financial states are refused —
   * a finalized invoice cannot be thrown away.
   */
  async discard(invoiceId: string, _actor?: string | null, _reason?: string) {
    const money = this.money();
    return money.repository.discard(money.tenantId, invoiceId);
  }

  /**
   * Repair: idempotently re-attempt accounting posting. Adopts an existing
   * linked entry rather than duplicating it.
   */
  async repairAccounting(invoiceId: string, actor?: string | null): Promise<FinalizeResult> {
    const money = this.money();
    return money.repository.repairAccounting(money.tenantId, invoiceId, actor);
  }
}

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}