import { Inject, Injectable, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

import { CacheService } from '../cache/cache.service';
import { CodMismatchService } from '../cod-mismatch/cod-mismatch.service';

import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { CustomerCreditDrizzleRepository } from './customer-credit-drizzle.repository';

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface GrantOverpaymentArgs {
  customerId: string;
  orderId: string;
  paymentId: string;
  orderTotal: number;
  paidBefore: number;
  newAmount: number;
  isPaid: boolean;
}

/**
 * Task 8 — per-customer credit ledger.
 *
 * Grant: overpayment on a PAID payment insert grants the MARGINAL excess
 * (excessAfter − excessBefore, clamped ≥ 0) as a positive CustomerCreditEntry,
 * so each payment grants only its own overpay — never the whole excess.
 *
 * Apply: staff-initiated by design ("offer apply credit"). Any staff role may
 * apply (record action, D3) — the actor is recorded in recordedBy /
 * entry.createdBy, so no approve_payments gate (that permission is for
 * verifying OTHER staff's entries). The applied amount is clamped to the
 * balance and the balance can never go negative: the customer row is locked
 * (SELECT ... FOR UPDATE) and the balance is re-read inside the same $tx.
 *
 * Money-arithmetic decision (documented): a customer_credit payment row
 * carries the covered amount in `amount` with `appliedCreditAmount = NULL`.
 * Coverage per the shared recompute is Σ(PAID amount) + Σ(appliedCreditAmount),
 * so setting both would double-count the same taka in systemDue. Provenance
 * lives in gatewayCode/account ('customer_credit') + the linked negative
 * credit entry (paymentId). The grant path is a pure credit entry (no payment
 * row, no appliedCreditAmount) — it does not change paidTotal.
 */
@Injectable()
export class CustomerCreditService {
  private readonly drizzleReads?: CustomerCreditDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly cache?: CacheService,
    // Shared COD alert recompute (Feature A) + analytics cache. Optional so
    // unit tests that build the service without them keep working.
    @Optional() private readonly codMismatch?: CodMismatchService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CustomerCreditDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-G, hr-schedule pattern):
   * 'customer-credit.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CUSTOMER_CREDIT_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only (balance,
   * getProfile); grant/apply are the packet22-A money closure
   * 'customer-credit.grant-spend' below. Enabled but unwired
   * throws rather than silently serving Prisma.
   */
  private drizzleRead(): {
    repository: CustomerCreditDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "customer-credit.reads" is enabled but ' +
          'DatabaseService is not wired into CustomerCreditModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet22-A money closure selection:
   * 'customer-credit.grant-spend' (granular; coordinator
   * registers it + env companions at integration — unknown
   * keys never enable, fail-to-Prisma until then). Governs
   * applyCredit here; the grant leg converts only inside a
   * converted payments tx (payments.create-verify requires
   * this closure) — the Prisma grantFromOverpayment below
   * stays for Prisma-path payments and courier-settlement
   * import, whose txs must never split across pools.
   */
  private drizzleGrantSpend(): {
    repository: CustomerCreditDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    const key = 'customer-credit.grant-spend' as ClosureKey;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "customer-credit.grant-spend" is enabled but ' +
          'DatabaseService is not wired into CustomerCreditModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Exact-money grant joining a converted payments TenantTx
   * (packet22-A). Called only from PaymentsService's Drizzle
   * create/verify branch; amounts are exact decimal text.
   */
  async grantFromOverpaymentDrizzle(
    tx: { query: (sql: string, params?: unknown[]) => Promise<any[]> },
    tenantId: string,
    args: {
      customerId: string;
      orderId: string;
      paymentId: string;
      orderTotal: string;
      paidBefore: string;
      newAmount: string;
      isPaid: boolean;
    },
  ) {
    if (!this.drizzleReads) {
      throw new Error(
        'grantFromOverpaymentDrizzle called but DatabaseService is ' +
          'not wired into CustomerCreditModule',
      );
    }
    return this.drizzleReads.grantInTx(tx, tenantId, args);
  }

  /**
   * Post-dispatch COD alert refresh. Resilient — mirrors invalidateAnalytics:
   * an alert failure must never break the credit mutation.
   */
  private async refreshCodAlert(orderId: string): Promise<void> {
    try {
      await this.codMismatch?.recompute(orderId);
    } catch {
      /* alert failure must not fail credit apply */
    }
  }

  private async invalidateAnalytics(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must not fail credit apply */
    }
  }

  async balance(customerId: string): Promise<number> {
    const drizzle = this.drizzleRead();
    {
      const sumText = await drizzle.repository.balanceSumText(
        drizzle.tenantId,
        customerId,
      );
      return round2(Number(sumText));
    }
  }

  /**
   * Marginal overpay grant. Called from PaymentsService.create INSIDE the
   * payment $transaction (cross-service tx pattern: tx passed first, mirroring
   * CustomerAddressService.syncFromOrder(tx, ...)). Returns the created entry
   * or null when there is nothing new to grant.
   */
  async grantFromOverpayment(tx: any, args: GrantOverpaymentArgs) {
    if (!args.isPaid) return null;
    const orderTotal = Number(args.orderTotal);
    const paidBefore = Number(args.paidBefore);
    const newAmount = Number(args.newAmount);
    if (
      [orderTotal, paidBefore, newAmount].some((n) => isNaN(n)) ||
      newAmount <= 0
    ) {
      return null;
    }
    const excessBefore = Math.max(0, paidBefore - orderTotal);
    const excessAfter = Math.max(0, paidBefore + newAmount - orderTotal);
    const marginal = round2(excessAfter - excessBefore);
    if (marginal <= 0) return null;
    return tx.customerCreditEntry.create({
      data: {
        customerId: args.customerId,
        orderId: args.orderId,
        paymentId: args.paymentId,
        amount: marginal,
        reason: `overpayment:${args.orderId}`,
      },
    });
  }

  /**
   * Staff applies customer credit against an order: creates a PAID
   * customer_credit payment row + a matching negative credit entry, atomically.
   * The applied amount is clamped to the live balance (never negative).
   */
  async applyCredit(orderId: string, amount: number | string, userId: string) {
    const requested = Number(amount);
    if (
      !Number.isFinite(requested) ||
      requested <= 0 ||
      Math.abs(requested * 100 - Math.round(requested * 100)) >= 1e-9
    ) {
      throw new BadRequestException(
        'Credit amount must be a positive amount with at most 2 decimal places',
      );
    }
    const drizzle = this.drizzleGrantSpend();
    {
      const result = await drizzle.repository.applyCredit(
        drizzle.tenantId,
        orderId,
        amount,
        userId,
      );
      await this.invalidateAnalytics();
      await this.refreshCodAlert(orderId);
      return result;
    }
  }

  /** Profile ledger: live balance + entries newest-first (Task 11 UI). */
  async getProfile(customerId: string) {
    const drizzle = this.drizzleRead();
    {
      const read = await drizzle.repository.profile(
        drizzle.tenantId,
        customerId,
      );
      return { balance: round2(Number(read.sumText)), entries: read.entries };
    }
  }
}
