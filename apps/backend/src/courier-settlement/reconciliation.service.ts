// ── Reconciliation actions: manual match (audited) + finance-rule approval (§11).
//
// A manual match resolves an unmatched row to an order/dispatch and re-runs the
// row rules so NO_MATCH clears honestly. Finance rules are declarative only (no
// expression evaluation) and gate finalization for generic/unproven providers.

import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  CourierSettlementPinnedDrizzleRepository,
  CourierSettlementPinnedClient,
} from './courier-settlement-pinned-drizzle.repository';
import { CourierSettlementActivityService } from './activity.service';
import { CourierSettlementExceptionsService } from './exceptions.service';
import { CourierSettlementImportService } from './courier-settlement-import.service';
import { SUPPORTED_COURIERS } from '../courier-manager/courier-status-mapper';
import { evaluateRules } from './reconciliation/rules';
import { matchRow } from './reconciliation/matcher';
import { getDescriptor } from './parsing/descriptors';
import { round2 } from './economics';
import type { Provider } from './parsing/types';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  courierSettlementDrizzleRead,
  courierSettlementDrizzleWrite,
} from './courier-settlement-drizzle.repository';


@Injectable()
export class CourierSettlementReconciliationService {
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
    private readonly activity: CourierSettlementActivityService,
    private readonly exceptions: CourierSettlementExceptionsService,
    private readonly importer: CourierSettlementImportService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  async manualMatch(rowId: string, orderId: string, reason: string | undefined, actor?: string | null) {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const result = await drizzle.repository.manualMatchRow(
        drizzle.tenantId, rowId, orderId, reason, actor,
      );
      await this.activity.record({
        invoiceId: result.invoiceId,
        action: 'MATCHED',
        actor: actor ?? null,
        detail: { rowNumber: result.rowNumber, orderId, manual: true, reason: reason ?? null },
      });
      await this.exceptions.refreshInvoiceState(result.invoiceId, actor);
      return result.row;
    }
  }

  /**
   * Re-run automatic matching for a row from its CURRENT identification fields
   * (§8 class A: "re-runs matching; may clear NO_MATCH"). A corrected tracking
   * code can resolve a NO_MATCH, and a bad correction can drop a stale match —
   * either way the rules are re-evaluated afterwards so the review state is
   * derived, never assumed.
   */
  async rematchRow(rowId: string) {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const prepared = await drizzle.repository.rematchPrepare(
        drizzle.tenantId, rowId,
      );
      // Prisma path dereferences row.invoice below; a missing row
      // throws there too — preserve, never invent a 404.
      const row = prepared!.row;
      const normalized = (row.normalized ?? {}) as Record<string, unknown>;
      const identifier = {
        rowNumber: row.rowNumber,
        consignmentId: row.consignmentId,
        displayId: str(normalized.displayId),
        trackingCode: str(normalized.trackingCode),
      };
      const match = matchRow(
        identifier,
        getDescriptor((row.invoice.provider ?? 'generic') as Provider).identifierOrder,
        prepared!.indexes,
      );
      await drizzle.repository.rematchApply(drizzle.tenantId, rowId, {
        matchMethod: match.matchMethod,
        matchContext: match.matchContext,
        orderId: match.orderId ?? null,
        dispatchId: match.dispatchId ?? null,
        credentialSetId: match.credentialSetId ?? null,
        matchedAt: match.matchMethod !== 'NONE' ? new Date() : null,
      });
      if (match.matchMethod !== 'NONE') {
        await this.activity.record({
          invoiceId: row.invoiceId,
          action: 'MATCHED',
          actor: null,
          detail: { rowNumber: row.rowNumber, orderId: match.orderId ?? null, auto: true, method: match.matchMethod },
        });
      }
      return this.revalidateRow(rowId);
    }
  }

  /** Targeted index build for one row's identifiers (no per-row N+1 elsewhere). */
  

  /** Re-run the rule evaluation for a row against its current persisted state. */
  async revalidateRow(rowId: string) {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const row = await drizzle.repository.revalidateRowData(
        drizzle.tenantId, rowId,
      );
      const findings = evaluateRules({
        scope: 'row',
        provider: row!.invoice.provider as Provider,
        rowClass: row!.rowClass,
        rowKind: row!.rowKind,
        hasIdentifier: !!row!.identifier,
        matched: row!.matchMethod !== 'NONE',
        residual: num(row!.declaredResidual),
        arithmeticDelta: 0,
        declaredCharges: num(row!.declaredCharges),
        effectiveCollected: num(row!.effectiveCollected),
        effectiveNet: num(row!.effectiveNet),
      });
      await this.exceptions.materialize({
        invoiceId: row!.invoiceId,
        rowId: row!.id,
        orderId: row!.orderId,
        dispatchId: row!.dispatchId,
        findings,
      });
      await this.exceptions.refreshInvoiceState(row!.invoiceId);
      return findings;
    }
  }

  /** Approve a declarative finance rule (§11). Every approval is a new version. */
  async approveFinanceRule(input: {
    courier: string;
    format?: string;
    netRule: string;
    chargeComponents?: unknown;
    residualThreshold?: number;
    tolerance?: number;
    identifierOrder?: unknown;
    note?: string;
    actor?: string | null;
  }) {
    const allowed = ['declared_field', 'collected_minus_charges', 'billing_when_no_collection', 'component_sum'];
    if (!allowed.includes(input.netRule)) {
      throw new BadRequestException(`netRule must be one of ${allowed.join(', ')}`);
    }
    // Part 5: the courier is a configured value, never free text. A typo used
    // to create a rule that silently never matched any invoice.
    if (!(SUPPORTED_COURIERS as readonly string[]).includes(input.courier)) {
      throw new BadRequestException(
        `Unknown courier "${input.courier}". Supported couriers: ${SUPPORTED_COURIERS.join(', ')}.`,
      );
    }
    const credentials = (this.pinnedClient() as any).courierCredentials;
    if (credentials?.findFirst) {
      const configured = await credentials.findFirst({
        where: { courier: input.courier, enabled: true },
        select: { id: true },
      });
      if (!configured) {
        throw new BadRequestException(
          `Courier "${input.courier}" is not enabled. Enable it in Settings → Couriers before approving a settlement rule.`,
        );
      }
    }
    const data = {
      netRule: input.netRule,
      chargeComponents: (input.chargeComponents ?? []) as never,
      identifierOrder: (input.identifierOrder ?? []) as never,
      residualThreshold: input.residualThreshold ?? 100,
      tolerance: input.tolerance ?? 1,
      note: input.note ?? null,
      approved: true,
      approvedById: input.actor ?? null,
      approvedAt: new Date(),
    };
    // Packet19-D writes: validation + credentials probe above stay
    // Prisma-pinned; archive+bump/create dual-paths below.
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      return drizzle.repository.approveFinanceRuleWrite(
        drizzle.tenantId,
        { courier: input.courier, format: input.format },
        data,
      );
    }
  }

  async listFinanceRules() {
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    {
      return drizzle.repository.listFinanceRules(drizzle.tenantId);
    }
  }

  /**
   * §12 — "Test against sample rows" before approval. Pure arithmetic over the
   * candidate rule + numbers the operator pastes in; no stored invoice formula
   * is ever evaluated (rules stay declarative).
   */
  testFinanceRule(input: {
    netRule: string;
    chargeComponents?: unknown;
    residualThreshold?: number;
    tolerance?: number;
    sample?: Record<string, unknown>;
  }) {
    const sample = input.sample ?? {};
    const collected = num(sample['collected']);
    const tolerance = num(input.tolerance) || 1;
    const threshold = num(input.residualThreshold) || 100;
    const components = Array.isArray(input.chargeComponents)
      ? (input.chargeComponents as { header?: string; field?: string; sign?: number }[])
      : [];
    const componentValues = (sample['components'] ?? {}) as Record<string, unknown>;
    const declaredNet = sample['net'] == null ? null : num(sample['net']);
    const billing = sample['billing'] == null ? null : num(sample['billing']);

    let charges: number;
    if (componentValues && components.length > 0 && Object.keys(componentValues).length > 0) {
      charges = components.reduce((acc, c) => {
        const key = c.header ?? c.field ?? '';
        return acc + Number(c.sign ?? 1) * num(componentValues[key]);
      }, 0);
    } else {
      charges = num(sample['charges']);
    }

    let net: number | null = null;
    let proven = true;
    let explanation = '';
    switch (input.netRule) {
      case 'declared_field':
        net = declaredNet;
        explanation =
          net == null
            ? 'declared_field needs the sample payout/net value.'
            : 'Net is the provider-declared payout exactly as pasted.';
        if (net == null) proven = false;
        break;
      case 'collected_minus_charges':
        net = round2(collected - charges);
        explanation = `Net = collected (${collected}) − charges (${charges}).`;
        break;
      case 'component_sum':
        net = round2(collected - charges);
        explanation = `Charges = Σ signed components (${charges}); net = collected − charges.`;
        break;
      case 'billing_when_no_collection':
        if (collected > 0) {
          proven = false;
          explanation =
            'billing_when_no_collection is fail-closed: collected > 0 makes this branch unproven (net blocked).';
        } else if (collected === 0 && billing != null) {
          net = -billing;
          explanation = `Net = −billing (${billing}) with no collection.`;
        } else {
          proven = false;
          explanation = 'collected must be 0 or the billing value must be provided.';
        }
        break;
      default:
        proven = false;
        explanation = `Unknown netRule "${input.netRule}".`;
    }

    if (net == null) {
      return { ok: false, proven, charges, net: null, residual: null, severity: null, explanation };
    }
    const residual = round2(collected - charges - net);
    const abs = Math.abs(residual);
    const severity = abs <= tolerance ? 'ok' : abs <= threshold ? 'yellow' : 'red';
    return {
      ok: proven && severity === 'ok',
      proven,
      charges: round2(charges),
      net: round2(net),
      residual,
      severity,
      explanation:
        severity === 'ok'
          ? `${explanation} Residual ${residual} is within tolerance ±${tolerance}.`
          : `${explanation} Residual ${residual} exceeds tolerance ±${tolerance} (${severity === 'red' ? 'red' : 'yellow'}).`,
    };
  }
}

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}
/** Identification fields are opaque strings — never coerced to a number. */
function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** Full configuration snapshot archived on each superseded rule version (§12). */
function ruleSnapshotOf(rule: {
  courier: string;
  format: string | null;
  netRule: string;
  chargeComponents: unknown;
  residualThreshold: unknown;
  tolerance: unknown;
  identifierOrder: unknown;
  note: string | null;
}) {
  return {
    courier: rule.courier,
    format: rule.format,
    netRule: rule.netRule,
    chargeComponents: rule.chargeComponents ?? [],
    residualThreshold: Number(rule.residualThreshold ?? 0),
    tolerance: Number(rule.tolerance ?? 0),
    identifierOrder: rule.identifierOrder ?? [],
    note: rule.note,
  };
}
