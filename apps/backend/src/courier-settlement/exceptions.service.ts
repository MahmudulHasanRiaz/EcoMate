// ── Exception lifecycle (§15): open → acknowledged → resolved/waived.
//
// Exceptions are materialised from the frozen ruleset so reads are cheap; the
// ruleset remains the only source of severity/blocking. Acknowledging a YELLOW
// exception is what unblocks finalization when the require-warning-ack setting
// is on. RED exceptions can never be acknowledged away.

import { Injectable } from '@nestjs/common';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  courierSettlementDrizzleRead,
  courierSettlementDrizzleWrite,
} from './courier-settlement-drizzle.repository';

import { PrismaService } from '../prisma/prisma.service';
import { CourierSettlementActivityService } from './activity.service';
import {
  evaluateRules,
  worstSeverity,
  type RuleContext,
  type RuleFinding,
} from './reconciliation/rules';

export interface MaterializeInput {
  invoiceId: string;
  rowId?: string | null;
  orderId?: string | null;
  dispatchId?: string | null;
  findings: RuleFinding[];
  context?: Record<string, unknown>;
}

@Injectable()
export class CourierSettlementExceptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: CourierSettlementActivityService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  /** Replace the open exceptions for a row/invoice with the current findings.
   * Acknowledged exceptions are preserved so a re-analysis never silently
   * un-acknowledges a warning the operator already accepted. */
  async materialize(input: MaterializeInput): Promise<void> {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      return drizzle.repository.materializeExceptions(drizzle.tenantId, input);
    }
  }

  async acknowledge(invoiceId: string, exceptionId: string, actor?: string | null) {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const updated = await drizzle.repository.acknowledgeException(
        drizzle.tenantId, invoiceId, exceptionId, actor,
      );
      await this.refreshInvoiceState(invoiceId, actor);
      return updated;
    }
  }

  /**
   * Import lands an invoice in ISSUE_FOUND / REVIEW_REQUIRED / READY_FOR_REVIEW
   * from its initial findings (§5 state machine). Resolving or re-evaluating
   * exceptions must be able to move it FORWARD again — otherwise an invoice
   * that once had a blocking finding could never be finalized even after the
   * issue was fixed. Only pre-finalize states are rewritten; financial states
   * are never touched by an exception refresh.
   */
  async refreshInvoiceState(invoiceId: string, actor?: string | null): Promise<string | null> {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const result = await drizzle.repository.refreshInvoiceState(
        drizzle.tenantId, invoiceId,
      );
      if (result.kind === 'missing') return null;
      if (result.kind === 'unchanged') return result.state;
      await this.activity.record({
        invoiceId,
        action: 'EFFECTIVE_STATE_CHANGED',
        actor: actor ?? null,
        detail: { from: result.from, to: result.to, reason: 'exception re-evaluation' },
        dedupeKey: `state-refresh:${invoiceId}:${result.from}:${result.to}`,
      });
      return result.to;
    }
  }

  /**
   * List exceptions. Scoped by invoice when `invoiceId` is given; otherwise the
   * cross-invoice work queue (the same population the overview KPI rolls up).
   * `status` narrows to the lifecycle state (`open` / `acknowledged` /
   * `resolved` / `waived`).
   */
  async list(invoiceId?: string, status?: string, take = 500, severity?: string) {
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    {
      return drizzle.repository.listExceptions(
        drizzle.tenantId, invoiceId, status, take, severity,
      );
    }
  }

  async openForInvoice(invoiceId: string) {
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    {
      return drizzle.repository.openExceptionsForInvoice(drizzle.tenantId, invoiceId);
    }
  }

  /** Evaluate the frozen ruleset for a single context and return the summary. */
  evaluate(ctx: RuleContext) {
    const findings = evaluateRules(ctx);
    return { findings, severity: worstSeverity(findings), blocking: findings.some((f) => f.blocking || f.severity === 'red') };
  }
}