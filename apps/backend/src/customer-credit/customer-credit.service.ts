import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentStatus } from '@prisma/client';
import { CacheService } from '../cache/cache.service';
import { CodMismatchService } from '../cod-mismatch/cod-mismatch.service';
import { deriveOrderDue } from '../common/finance/order-due';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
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
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('customer-credit.reads', tenantId)) {
      return null;
    }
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
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    const key = 'customer-credit.grant-spend' as ClosureKey;
    if (!this.flags?.isClosureEnabled(key, tenantId)) return null;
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
    if (drizzle) {
      const sumText = await drizzle.repository.balanceSumText(
        drizzle.tenantId,
        customerId,
      );
      return round2(Number(sumText));
    }
    // Packet51-G shadow (OFF): balance/profile reads only;
    // grant/apply money legs never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const agg = await this.prisma.customerCreditEntry.aggregate({
        where: { customerId },
        _sum: { amount: true },
      });
      return round2(Number(agg._sum.amount ?? 0));
    };
    return (
      shadowReadOrNull(
        this.shadow,
        'customer-credit.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () =>
              round2(Number(await repo.balanceSumText(tenantId, customerId)))
          : null,
      ) ?? prismaRead()
    );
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
    if (drizzle) {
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
    const result = await this.prisma.$transaction(async (tx) => {
      // Lock the order row first (same lock payments.create/verify take,
      // same order-then-customer order everywhere = no deadlock cycle):
      // without it a payment landing concurrently could cover the due
      // while this apply also spends credit against it.
      await tx.$queryRawUnsafe(
        'SELECT id FROM "Order" WHERE id = $1 FOR UPDATE',
        orderId,
      );
      const order = await tx.order.findFirst({
        where: { id: orderId },
        include: {
          payments: {
            select: {
              amount: true,
              status: true,
              gatewayCode: true,
              appliedCreditAmount: true,
            },
          },
        },
      });
      if (!order) throw new NotFoundException('Order not found');
      const customerId = (order as any).customerId;
      if (!customerId) {
        throw new BadRequestException(
          'Order has no customer — credit cannot be applied',
        );
      }
      // Lock the customer row — serializes concurrent applies so two
      // simultaneous requests cannot both spend the same balance.
      await tx.$queryRawUnsafe(
        'SELECT id FROM "CustomerProfile" WHERE id = $1 FOR UPDATE',
        customerId,
      );
      const agg = await tx.customerCreditEntry.aggregate({
        where: { customerId },
        _sum: { amount: true },
      });
      const bal = Number(agg._sum.amount ?? 0);
      // Cap at what the order still owes (audit 2026-12-09): previously
      // only the balance clamped the apply, so staff could burn credit
      // far beyond the order total (or double-apply on a retry) and the
      // excess vanished — no overpay grant runs on this path. Due uses
      // the ONE shared formula (row-less PAID orders owe 0).
      const { due } = deriveOrderDue({
        total: (order as any).total,
        payments: (order as any).payments,
        paymentStatus: (order as any).paymentStatus,
      });
      if (due <= 0) {
        throw new BadRequestException(
          'Order has no outstanding due — credit cannot be applied',
        );
      }
      const use = round2(Math.min(requested, bal, due));
      if (use <= 0) throw new BadRequestException('No credit available');
      const now = new Date();
      const payment = await tx.payment.create({
        data: {
          orderId,
          gatewayCode: 'customer_credit',
          account: 'customer_credit',
          amount: use,
          // NULL by design: coverage = Σ(PAID amount) + Σ(appliedCreditAmount)
          // — setting both would double-count this taka in systemDue.
          appliedCreditAmount: null,
          status: PaymentStatus.PAID,
          recordedBy: `staff:${userId}`,
          submittedBy: `staff:${userId}`,
          verifiedBy: userId,
          verifiedAt: now,
          recordedAt: now,
        },
      });
      const entry = await tx.customerCreditEntry.create({
        data: {
          customerId,
          orderId,
          paymentId: payment.id,
          amount: -use,
          reason: `applied:${orderId}`,
          createdBy: userId,
        },
      });
      return { payment, entry, applied: use, balance: round2(bal - use) };
    });
    await this.invalidateAnalytics();
    await this.refreshCodAlert(orderId);
    return result;
  }

  /** Profile ledger: live balance + entries newest-first (Task 11 UI). */
  async getProfile(customerId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const read = await drizzle.repository.profile(
        drizzle.tenantId,
        customerId,
      );
      return { balance: round2(Number(read.sumText)), entries: read.entries };
    }
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const [agg, entries] = await Promise.all([
        this.prisma.customerCreditEntry.aggregate({
          where: { customerId },
          _sum: { amount: true },
        }),
        this.prisma.customerCreditEntry.findMany({
          where: { customerId },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return { balance: round2(Number(agg._sum.amount ?? 0)), entries };
    };
    return (
      shadowReadOrNull(
        this.shadow,
        'customer-credit.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const read = await repo.profile(tenantId, customerId);
              return {
                balance: round2(Number(read.sumText)),
                entries: read.entries,
              };
            }
          : null,
      ) ?? prismaRead()
    );
  }
}
