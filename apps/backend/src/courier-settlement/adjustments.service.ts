// ── Adjustments (§8, §9, §10) — the 3 correction classes.
//
//   A. source/business correction → overrides identification fields only.
//   B. courier-cost correction    → effectiveCharges override + projection recompute.
//   C. settlement/net correction  → effectiveCollected/effectiveNet overrides.
//
// Every record is append-only (original preserved). A B/C correction posts a
// compensating journal from declared deltas; a ΔR ≠ 0 correction without a
// declared counterpart is rejected at validation. Raw values are never mutated.

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  CourierSettlementPinnedDrizzleRepository,
  CourierSettlementPinnedClient,
} from './courier-settlement-pinned-drizzle.repository';
import { CacheService } from '../cache/cache.service';
import { CourierSettlementAccountingService } from './courier-settlement-accounting.service';
import { CourierSettlementActivityService } from './activity.service';
import { CourierSettlementCostService } from './cost-projection.service';
import { CourierSettlementReconciliationService } from './reconciliation.service';
import { CourierSettlementExceptionsService } from './exceptions.service';
import { buildCorrectionEntry, round2, type Counterpart } from './accounting/courier-accounting';
import { INVOICE_DISPLAY_PREFIX } from './courier-settlement.constants';
import { aggregateInvoiceTotals } from './snapshot.service';
import { evaluateRules } from './reconciliation/rules';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { courierSettlementDrizzleRead } from './courier-settlement-drizzle.repository';
import { courierSettlementAdjustmentsDrizzle } from './courier-settlement-money-drizzle.repository';


export type AdjustmentClass = 'source' | 'cost' | 'settlement';

export interface CreateAdjustmentInput {
  invoiceId: string;
  rowId?: string | null;
  adjustmentClass: AdjustmentClass;
  field: string;
  adjustedValue: string | number;
  reason?: string;
  counterpart?: Counterpart | null;
  actor?: string | null;
}

/**
 * Pre-finalize states: still in the review/ingest phase. Never rewritten to
 * ADJUSTED by a correction — only the exception refresh may move them.
 */
const PRE_FINALIZE_STATES = [
  'UPLOADED',
  'ANALYZED',
  'MAPPING_REQUIRED',
  'IMPORTING',
  'READY_FOR_REVIEW',
  'REVIEW_REQUIRED',
  'ISSUE_FOUND',
] as const;

@Injectable()
export class CourierSettlementAdjustmentsService {
  private readonly logger = new Logger(CourierSettlementAdjustmentsService.name);

  private pinnedRepo?: CourierSettlementPinnedDrizzleRepository;
  private pinnedClient(): any {
    if (!this.pinnedRepo) {
      const database =
        (this as any).pinnedDatabase ?? (this as any).database;
      if (database)
        this.pinnedRepo = new CourierSettlementPinnedDrizzleRepository(database);
    }
    return CourierSettlementPinnedClient(this.pinnedRepo, this.legacyClient);
  }

  constructor(
    private readonly legacyClient: PrismaService,
    private readonly accounting: CourierSettlementAccountingService,
    private readonly activity: CourierSettlementActivityService,
    private readonly cost: CourierSettlementCostService,
    private readonly reconciliation: CourierSettlementReconciliationService,
    private readonly exceptions: CourierSettlementExceptionsService,
    private readonly cache?: CacheService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  async create(input: CreateAdjustmentInput) {
    // Packet23-C 'courier-settlement.adjustments' money closure
    // (flag OFF): cost/settlement classes only. Source class is
    // non-money and pinned to Prisma (rematchRow closure).
    if (input.adjustmentClass !== 'source') {
      const money = courierSettlementAdjustmentsDrizzle(
        this.database,
        this.flags,
      );
      {
        const record = await money.repository.createAdjustment(
          money.tenantId,
          { ...input, adjustmentClass: input.adjustmentClass },
        );
        await this.invalidateFinancialCaches();
        return record;
      }
    }
    const invoice = await this.pinnedClient().courierSettlementInvoice.findFirst({
      where: { id: input.invoiceId },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');

    const row = input.rowId
      ? await this.pinnedClient().courierSettlementRow.findFirst({ where: { id: input.rowId } })
      : null;

    // Class A never touches money: identification fields are opaque strings
    // (tracking code, classification, delivery date), so they bypass parseMoney
    // — coercing 'TRK-123' through it would store 0 and destroy the value.
    if (input.adjustmentClass === 'source') {
      return this.createSourceAdjustment(input, row);
    }

    const before = this.readTarget(row, input.field);
    const adjusted = parseMoney(input.adjustedValue);
    const difference = round2(adjusted - before);

    if (input.adjustmentClass === 'cost') {
      return this.createCostAdjustment(input, invoice, row, before, adjusted, difference);
    }
    return this.createSettlementAdjustment(input, invoice, row, before, adjusted, difference);
  }

  /**
   * §8 class A — overrides identification fields only. Raw values are recorded
   * verbatim (no money coercion), no journal is posted, `difference` stays null
   * (the class carries no financial delta), and matching is re-run so a
   * corrected identifier can clear NO_MATCH (or drop a stale match).
   */
  private async createSourceAdjustment(
    input: CreateAdjustmentInput,
    row: Awaited<ReturnType<PrismaService['courierSettlementRow']['findUnique']>>,
  ) {
    const originalValue = readRawTarget(row, input.field);
    const adjustedValue = String(input.adjustedValue ?? '').trim();

    const record = await this.pinnedClient().courierSettlementAdjustment.create({
      data: {
        invoiceId: input.invoiceId,
        rowId: input.rowId ?? null,
        adjustmentClass: 'source',
        field: input.field,
        originalValue,
        adjustedValue,
        difference: null,
        reason: input.reason ?? null,
        userId: input.actor ?? null,
      },
    });

    if (row) {
      const normalized = { ...((row.normalized as object) ?? {}) } as Record<string, unknown>;
      normalized[input.field] = adjustedValue;
      await this.pinnedClient().courierSettlementRow.update({
        where: { id: row.id },
        data: {
          hasAdjustment: true,
          normalized: normalized as never,
          // consignmentId is a first-class column — keep it in sync so the
          // next match (and every index built from it) sees the correction.
          ...(input.field === 'consignmentId'
            ? { consignmentId: adjustedValue === '' ? null : adjustedValue }
            : {}),
        },
      });
      // §8 class A: "re-runs matching; may clear NO_MATCH".
      await this.reconciliation.rematchRow(row.id);
    }

    await this.afterCascade(input.invoiceId, input.actor, false);
    return record;
  }

  private async createCostAdjustment(
    input: CreateAdjustmentInput,
    invoice: { id: string; displayId: string },
    row: Awaited<ReturnType<PrismaService['courierSettlementRow']['findUnique']>>,
    before: number,
    adjusted: number,
    difference: number,
  ) {
    // For a cost correction the dependent side is declared explicitly.
    const counterpart: Counterpart | null =
      input.counterpart ?? (Math.abs(difference) > 0 ? null : 'net');
    const deltaC = difference;
    const deltaN = counterpart === 'net' ? round2(-difference) : 0;
    const deltaG = counterpart === 'gross' ? difference : 0;

    const validation = buildCorrectionEntry({
      deltaG,
      deltaC,
      deltaN,
      counterpart,
      residualThreshold: await this.threshold(),
    });
    if (validation.rejected) {
      throw new BadRequestException(validation.rejectionReason);
    }

    let journalEntryId: string | null = null;
    if (invoice) {
      const posted = await this.accounting.postCorrection({
        invoiceId: input.invoiceId,
        deltaG,
        deltaC,
        deltaN,
        counterpart,
        entryDate: this.accounting.dhakaEntryDate(),
        referenceNo: `${INVOICE_DISPLAY_PREFIX}-${invoice.displayId}-adj`,
        description: `Correction of ${invoice.displayId} (${input.field}, counterpart=${counterpart ?? 'none'})`,
        actor: input.actor ?? null,
      });
      journalEntryId = posted.journalEntryId;
    }

    const record = await this.pinnedClient().courierSettlementAdjustment.create({
      data: {
        invoiceId: input.invoiceId,
        rowId: input.rowId ?? null,
        adjustmentClass: 'cost',
        field: input.field,
        originalValue: String(before),
        adjustedValue: String(adjusted),
        difference,
        reason: input.reason ?? null,
        counterpart,
        userId: input.actor ?? null,
        journalEntryId,
      },
    });

    if (row) {
      await this.pinnedClient().courierSettlementRow.update({
        where: { id: row.id },
        data: {
          effectiveCharges: adjusted,
          effectiveResidual: round2(
            num(row.effectiveCollected) - adjusted - num(row.effectiveNet),
          ),
          hasAdjustment: true,
        },
      });
      if (row.orderId) await this.cost.writeBack(row.orderId, undefined, input.actor);
    }

    await this.afterCascade(input.invoiceId, input.actor, true);
    return record;
  }

  private async createSettlementAdjustment(
    input: CreateAdjustmentInput,
    invoice: { id: string; displayId: string },
    row: Awaited<ReturnType<PrismaService['courierSettlementRow']['findUnique']>>,
    before: number,
    adjusted: number,
    difference: number,
  ) {
    const isNet = input.field === 'effectiveNet' || input.field === 'net';
    const isCollected = input.field === 'effectiveCollected' || input.field === 'collected';
    const counterpart: Counterpart | null =
      input.counterpart ?? (isCollected ? 'gross' : null);
    const deltaN = isNet ? difference : 0;
    const deltaG = isCollected ? difference : 0;

    const validation = buildCorrectionEntry({
      deltaG,
      deltaC: 0,
      deltaN,
      counterpart,
      residualThreshold: await this.threshold(),
    });
    if (validation.rejected) {
      throw new BadRequestException(validation.rejectionReason);
    }

    const posted = await this.accounting.postCorrection({
      invoiceId: input.invoiceId,
      deltaG,
      deltaC: 0,
      deltaN,
      counterpart,
      entryDate: this.accounting.dhakaEntryDate(),
      referenceNo: `${INVOICE_DISPLAY_PREFIX}-${invoice.displayId}-adj`,
      description: `Correction of ${invoice.displayId} (${input.field}, counterpart=${counterpart ?? 'none'})`,
      actor: input.actor ?? null,
    });

    const record = await this.pinnedClient().courierSettlementAdjustment.create({
      data: {
        invoiceId: input.invoiceId,
        rowId: input.rowId ?? null,
        adjustmentClass: 'settlement',
        field: input.field,
        originalValue: String(before),
        adjustedValue: String(adjusted),
        difference,
        reason: input.reason ?? null,
        counterpart,
        userId: input.actor ?? null,
        journalEntryId: posted.journalEntryId,
      },
    });

    if (row) {
      await this.pinnedClient().courierSettlementRow.update({
        where: { id: row.id },
        data: {
          ...(isNet ? { effectiveNet: adjusted } : {}),
          ...(isCollected ? { effectiveCollected: adjusted } : {}),
          effectiveResidual: round2(
            (isCollected ? adjusted : num(row.effectiveCollected)) -
              num(row.effectiveCharges) -
              (isNet ? adjusted : num(row.effectiveNet)),
          ),
          hasAdjustment: true,
        },
      });
    }

    await this.afterCascade(input.invoiceId, input.actor, true);
    return record;
  }

  /** Reverse a prior correction: full compensating reversal, original preserved. */
  async reverse(adjustmentId: string, reason: string, actor?: string | null) {
    // Packet23-C money closure (flag OFF), all classes.
    const money = courierSettlementAdjustmentsDrizzle(
      this.database,
      this.flags,
    );
    {
      const reversal = await money.repository.reverseAdjustment(
        money.tenantId,
        adjustmentId,
        reason,
        actor,
      );
      await this.invalidateFinancialCaches();
      return reversal;
    }
  }

  async list(invoiceId: string) {
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    {
      return drizzle.repository.listAdjustments(drizzle.tenantId, invoiceId);
    }
  }

  /** Post-commit cache invalidation for the Drizzle money path
   *  (afterCascade does the same inline on the Prisma path). */
  private async invalidateFinancialCaches(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
      await this.cache?.invalidateByPrefix('courier-settlement:');
    } catch {
      /* cache failure must not fail the adjustment */
    }
  }

  /** Recompute invoice counters + invalidate derived caches (§8.3). */
  private async afterCascade(invoiceId: string, actor: string | null | undefined, financial: boolean) {
    const adjustments = await this.pinnedClient().courierSettlementAdjustment.count({
      where: { invoiceId, reversalOfId: null },
    });
    const current = await this.pinnedClient().courierSettlementInvoice.findFirst({
      where: { id: invoiceId },
      select: { state: true },
    });
    const preFinalize = current
      ? (PRE_FINALIZE_STATES as readonly string[]).includes(current.state)
      : false;
    if (preFinalize) {
      // A correction made during review must not shove a pre-finalize invoice
      // into ADJUSTED (that state is not claimable and would strand it). Its
      // state stays a function of its open exceptions instead.
      await this.exceptions.refreshInvoiceState(invoiceId, actor);
    }

    // §16: the stored `effectiveTotals` column feeds the invoice LIST and the
    // accounting repair path — it must track the correction, or every surface
    // that reads the column shows pre-adjustment figures. Aggregate in the DB
    // (constant queries) instead of loading every row of the invoice.
    const { totals } = await aggregateInvoiceTotals(this.pinnedClient(), invoiceId);
    await this.pinnedClient().courierSettlementInvoice.update({
      where: { id: invoiceId },
      data: {
        effectiveTotals: totals as never,
        ...(preFinalize ? {} : { state: 'ADJUSTED' }),
      },
    });
    await this.activity.record({
      invoiceId,
      action: 'ADJUSTED',
      actor: actor ?? null,
      detail: { adjustmentCount: adjustments },
    });
    if (financial) {
      try {
        await this.cache?.invalidateByPrefix('analytics:');
        await this.cache?.invalidateByPrefix('courier-settlement:');
      } catch {
        /* cache failure must not fail the adjustment */
      }
    }
  }

  private readTarget(
    row: { declaredCollected: unknown; declaredCharges: unknown; declaredNet: unknown; effectiveCollected: unknown; effectiveCharges: unknown; effectiveNet: unknown } | null,
    field: string,
  ): number {
    if (!row) return 0;
    const map: Record<string, unknown> = {
      collected: row.effectiveCollected,
      charges: row.effectiveCharges,
      net: row.effectiveNet,
      effectiveCollected: row.effectiveCollected,
      effectiveCharges: row.effectiveCharges,
      effectiveNet: row.effectiveNet,
      declaredCollected: row.declaredCollected,
      declaredCharges: row.declaredCharges,
      declaredNet: row.declaredNet,
    };
    return num(map[field]);
  }

  private async threshold(): Promise<number> {
    const s = await this.pinnedClient().systemSetting.findFirst({
      where: { key: 'courier_settlement_residual_threshold' },
    });
    const v = Number(s?.value);
    return Number.isFinite(v) && v > 0 ? v : 100;
  }

  /** Validation helper surfaced to the UI: preview + rule findings. */
  previewCorrection(deltaG: number, deltaC: number, deltaN: number, counterpart: Counterpart | null) {
    const result = buildCorrectionEntry({ deltaG, deltaC, deltaN, counterpart });
    const findings = evaluateRules({
      scope: 'adjustment',
      correctionDeltaR: result.deltaR,
      correctionCounterpart: counterpart,
    });
    return { ...result, findings };
  }
}

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Raw (string) read of an identification field — the row column, else normalized. */
function readRawTarget(
  row: { normalized: unknown; consignmentId?: string | null } | null,
  field: string,
): string {
  if (!row) return '';
  const direct = (row as Record<string, unknown>)[field];
  const normalized = (row.normalized ?? {}) as Record<string, unknown>;
  const value = direct ?? normalized[field];
  if (value === null || value === undefined) return '';
  return value instanceof Date ? value.toISOString() : String(value);
}
function parseMoney(v: string | number): number {
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? round2(n) : 0;
}