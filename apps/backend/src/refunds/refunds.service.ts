import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { CodMismatchService } from '../cod-mismatch/cod-mismatch.service';
import {
  DispatchCancelService,
  type DispatchCancelPlan,
} from '../dispatch-cancel/dispatch-cancel.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';
import { restoreForOrderInTx } from '../stock/cancel-return-stock-drizzle.repository';

import type { RefundWhereInput } from '../database/shared-types';
import { CreateRefundDto, UpdateRefundStatusDto } from './dto/refund.dto';
import {
  requireConfiguredGateway,
  resolvePaymentAccountId,
} from '../payments/payment-account';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';

import { RefundsDrizzleRepository, RefundsTargetCancelledPinnedError, selectRefundsCancelToo, selectRefundsCreateApprove, selectRefundsCreateTargetStatus, selectRefundsReads, selectRefundsWrites } from './refunds-drizzle.repository';
import { TenantEventsService } from '../realtime/tenant-events.service';
import {
  RefundsPinnedDrizzleRepository,
  refundsPinned,
  type PinnedOps,
} from './refunds-pinned-drizzle.repository';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ['approved', 'rejected'],
  approved: ['completed', 'rejected'],
  completed: [],
  rejected: [],
};

@Injectable()
export class RefundsService {
  private readonly drizzleReads?: RefundsDrizzleRepository;

  /** WS-first (ADR-010): refund changes move the payments topic
   * (pending-refunds alert) + dashboard; invalidation only, no amounts. */
  private publishRefund(action: string, id?: string, orderId?: string, status?: unknown): void {
    publishTenantTopics(this.tenantEvents, ['payments', 'dashboard'], {
      action,
      id,
      orderId,
      status: status != null ? String(status) : undefined,
    });
  }

  constructor(
    private readonly prisma: PrismaService,
    // The shared order-cancel release routine (StockModule is @Global). The
    // atomic cancel-with-refund MUST release managed + physical reservations
    // exactly like the plain cancel path; it previously missed this entirely.
    private readonly cancelReturnStock: CancelReturnStockService,
    @Optional() private readonly cache?: CacheService,
    // Shared COD alert recompute (Feature A). Optional so existing unit
    // tests that build RefundsService without it keep working.
    @Optional() private readonly codMismatch?: CodMismatchService,
    // Cancel a DISPATCHED order with its dispatch (owner directive
    // 2026-10-21). Optional for the same reason (unit tests build
    // RefundsService without it) — production always wires it: RefundsModule
    // imports DispatchCancelModule.
    @Optional() private readonly dispatchCancel?: DispatchCancelService,
    // Phase 2 — auto-journal for recorded refunds (the mirror of the original
    // receipt). Optional so existing unit tests keep working.
    @Optional() private readonly paymentJournal?: PaymentJournalService,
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
    // WS-first topic publisher (ADR-010). Optional so unit constructions
    // without RealtimeModule keep working; publish is fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleReads = database
      ? new RefundsDrizzleRepository(database)
      : undefined;
    this.pinnedRepo = database
      ? new RefundsPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: RefundsPinnedDrizzleRepository;

  private pinned() {
    return refundsPinned(this.pinnedRepo);
  }

  /**
   * Structural client for payments/payment-account helpers
   * (requireConfiguredGateway / resolvePaymentAccountId), backed by
   * pinned SQL — same delegates/args those helpers issue.
   */
  private paymentAccountClient() {
    const pinned = this.pinned();
    return {
      paymentGateway: {
        findFirst: async (args: any) => {
          const code = args?.where?.code;
          const conds: any[] =
            code && typeof code === 'object'
              ? [['code', 'ilikeEq', code.equals]]
              : [['code', 'eq', code]];
          return pinned.repository.one(
            pinned.tenantId,
            'PaymentGateway',
            conds,
            {
              select: args?.select ? Object.keys(args.select) : undefined,
            },
          );
        },
      },
      account: {
        findFirst: async (args: any) =>
          pinned.repository.one(
            pinned.tenantId,
            'Account',
            [['id', 'eq', args?.where?.id]],
            {
              select: args?.select ? Object.keys(args.select) : undefined,
            },
          ),
      },
    };
  }

  /** Refund row + order/processor include shape (Prisma include parity). */
  private async withRefundIncludes(ops: PinnedOps, refund: any) {
    const order = await ops.one('Order', [['id', 'eq', refund.orderId]], {
      select: ['id', 'displayId'],
    });
    const processor = refund.processedBy
      ? await ops.one('UserProfile', [['id', 'eq', refund.processedBy]], {
          select: ['id', 'firstName', 'lastName'],
        })
      : null;
    return { ...refund, order, processor };
  }

  /**
   * Dual-path read selection (packet16-F, hr-schedule pattern):
   * 'refunds.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_REFUNDS_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only (findAll/findOne);
   * create/updateStatus stay Prisma pinned incl. every money
   * pre-read. Enabled but unwired throws rather than silently
   * serving Prisma.
   */
  private drizzleRead() {
    return selectRefundsReads(this.flags, this.drizzleReads);
  }

  /**
   * Business analytics freshness (P2 §6): refunds feed the reversal line,
   * the informational total and settlement. No-op without cache; resilient.
   */
  private async invalidateAnalytics(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must not fail refunds */
    }
  }

  /**
   * Post-dispatch COD alert refresh (Feature A). Resilient — mirrors
   * invalidateAnalytics: an alert failure must never break the mutation.
   */
  private async refreshCodAlert(orderId: string): Promise<void> {
    try {
      await this.codMismatch?.recompute(orderId);
    } catch {
      /* alert failure must not fail refunds */
    }
  }

  async findAll(query: {
    page?: number;
    perPage?: number;
    status?: string;
    orderId?: string;
  }) {
    const page = Math.max(1, query.page || 1);
    const perPage = Math.max(1, Math.min(100, query.perPage || 10));
    const where: RefundWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.orderId) where.orderId = query.orderId;

    const drizzle = this.drizzleRead();
    {
      const { data, total } = await drizzle.repository.listRefunds(
        drizzle.tenantId,
        { status: query.status, orderId: query.orderId },
        page,
        perPage,
      );
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    }
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    {
      const refund = await drizzle.repository.refundById(drizzle.tenantId, id);
      if (!refund) throw new NotFoundException('Refund not found');
      return refund;
    }
  }

  async create(dto: CreateRefundDto, recordedBy?: string, actorEmail?: string) {
    // Packet22-B money closure ('refunds.create-approve', flag-off):
    // plain create only. Packet24-E ('refunds.create-target-
    // status', flag-off): targetStatusId naming a NON-Cancelled
    // status converts whole-tx. Packet29-A ('refunds.cancel-too',
    // flag-off): cancelToo converts whole-tx now that
    // restoreForOrderInTx is integrated + golden-proven
    // (packet28-A) and dispatch-cancel apply has an InTx twin:
    // refund+ledger+Cancelled/REFUNDED+timeline+stock release+
    // dispatch flip in ONE withTenant tx, Prisma leg order.
    // prepare() (external courier push) stays pre-tx, preceded
    // by the read-only guard precheck twin so a rejected refund
    // never pushes a courier cancel; the write tx re-checks
    // every guard under the order lock (full-coverage cap,
    // stray-dispatch refusal). No dispatchCancel wired -> no
    // plan, in-tx active-dispatch guard applies (Prisma parity).
    // REFUSED, pinned to Prisma even with flags on:
    // targetStatusId=Cancelled without cancelToo (separate
    // two-tx closure: refund tx, then status+release tx, no
    // full-coverage rule, PARTIAL_REFUNDED possible) — its own
    // packet; converting it here would widen this key.
    if (dto.cancelToo) {
      const drizzle = selectRefundsCancelToo(this.flags, this.drizzleReads);
      {
        await drizzle.repository.assertCancelTooPrechecks(
          drizzle.tenantId,
          dto,
        );
        const dispatchPlan = this.dispatchCancel
          ? await this.dispatchCancel.prepare(dto.orderId, recordedBy)
          : undefined;
        const { refund, mirrors } = await drizzle.repository.createRefund(
          drizzle.tenantId,
          dto,
          recordedBy,
          actorEmail,
          dispatchPlan,
        );
        // Post-commit product-cache invalidation (Prisma's
        // release invalidated inside the tx; packet28-A
        // precedent moves it after commit, resilient).
        try {
          await this.cache?.invalidateByPrefix('product:');
        } catch {
          /* cache failure must not fail refunds */
        }
        await this.afterRefundCreate(dto.orderId, mirrors);
        return refund;
      }
    }
    if (!dto.cancelToo && dto.targetStatusId) {
      const drizzle = selectRefundsCreateTargetStatus(
        this.flags,
        this.drizzleReads,
      );
      {
        try {
          const { refund, mirrors } = await drizzle.repository.createRefund(
            drizzle.tenantId,
            dto,
            recordedBy,
            actorEmail,
          );
          await this.afterRefundCreate(dto.orderId, mirrors);
          return refund;
        } catch (err) {
          // Cancelled target: repo threw before any write (tx
          // rolled back clean) — fall through to Prisma pinned
          // path below, byte-identical.
          if (!(err instanceof RefundsTargetCancelledPinnedError)) throw err;
        }
      }
    }
    if (!dto.cancelToo && !dto.targetStatusId) {
      const drizzle = selectRefundsCreateApprove(this.flags, this.drizzleReads);
      {
        const { refund, mirrors } = await drizzle.repository.createRefund(
          drizzle.tenantId,
          dto,
          recordedBy,
          actorEmail,
        );
        await this.afterRefundCreate(dto.orderId, mirrors);
        return refund;
      }
    }
    const pinned = this.pinned();
    const order = await pinned.repository.one(
      pinned.tenantId,
      'Order',
      [['id', 'eq', dto.orderId]],
      { select: ['id', 'total', 'kind', 'timeline'] },
    );
    if (!order) throw new NotFoundException('Order not found');

    // Refunds return MONEY, so the ceiling is what was actually collected —
    // not what the order was worth. A COD order that was never paid, or a
    // return/exchange row that carries no collection of its own, has nothing to
    // give back; capping at `total` (the previous behaviour) let both through
    // and wrote a revenue reversal with no matching collection.
    // A missing kind is treated as SALE: every row created before the column
    // existed is a normal sale, and defaulting to non-sale would make legacy
    // orders un-refundable.
    if ((order.kind ?? 'SALE') !== 'SALE') {
      throw new BadRequestException(
        'Refunds can only be issued against a sale order. This order is a ' +
          `${order.kind} transaction — reverse it through its own return/exchange flow.`,
      );
    }

    // D5 input gate: destination + reason up front, before any business-rule
    // check — a refund without a destination is an unauditable movement.
    if (!dto.method || !String(dto.method).trim()) {
      throw new BadRequestException(
        'Refund method is required — where the money went back (e.g. bkash, cash).',
      );
    }
    if (!dto.reason || !String(dto.reason).trim()) {
      throw new BadRequestException(
        'Refund reason is required — it is recorded on the ledger row.',
      );
    }
    // Money is 2dp (Decimal(12,2)): a >2dp amount would silently round
    // in the DB and diverge from the gateway/ledger figure. Internal
    // callers bypass the DTO, so enforce here too.
    if (
      !Number.isFinite(dto.amount) ||
      dto.amount <= 0 ||
      Math.abs(dto.amount * 100 - Math.round(dto.amount * 100)) >= 1e-9
    ) {
      throw new BadRequestException(
        'Refund amount must be a positive amount with at most 2 decimal places',
      );
    }

    // Part 4: refunds are staff writes — the destination gateway must exist in
    // configuration (legacy callers may only send `method`, which is then the
    // code). The mapped account is stamped unless an eligible one is supplied.
    const refundGatewayCode = dto.gatewayCode || dto.method;
    const refundGateway = await requireConfiguredGateway(
      this.paymentAccountClient(),
      refundGatewayCode,
    );
    const refundAccountId = await resolvePaymentAccountId(
      this.paymentAccountClient(),
      {
        accountId: dto.accountId,
        gatewayAccountId: refundGateway?.accountId,
      },
    );

    const paidAgg = await pinned.repository.aggregate(
      pinned.tenantId,
      'Payment',
      [
        ['orderId', 'eq', dto.orderId],
        ['status', 'eq', 'PAID'],
      ],
      { sum: ['amount'] },
    );
    const paidAmount = Number(paidAgg._sum.amount || 0);
    if (paidAmount <= 0) {
      throw new BadRequestException(
        'This order has no completed payment, so there is nothing to refund.',
      );
    }

    // Gate rule (single source of truth — shared with the cancel gate in
    // orders.service): outstanding = netPaid − legacyRefunded, where netPaid
    // is Σ signed PAID payment rows (Task 5 negative corrections included)
    // and legacyRefunded is Σ approved/completed Refund rows with method
    // NULL (recorded before ledger mirroring). Every new-flow refund carries
    // method + a matching negative payment row, so counting new rows here
    // would double-count — they are counted via the ledger instead.
    const legacyAgg = await pinned.repository.aggregate(
      pinned.tenantId,
      'Refund',
      [
        ['orderId', 'eq', dto.orderId],
        ['status', 'in', ['approved', 'completed']],
        ['method', 'isNull'],
      ],
      { sum: ['amount'] },
    );
    const legacyRefunded = Number(legacyAgg._sum.amount || 0);
    const outstanding = round2(paidAmount - legacyRefunded);
    if (dto.amount > outstanding) {
      throw new BadRequestException(
        `Refund amount (${dto.amount}) exceeds the amount actually paid less prior refunds (outstanding refundable: ${outstanding})`,
      );
    }

    // Atomic cancel-too requires FULL coverage: a partial refund would leave
    // outstanding > 0 and the cancel gate would still block afterwards, so
    // accepting it would promise an atomic cancel it cannot deliver.
    if (dto.cancelToo && dto.amount < outstanding) {
      throw new BadRequestException(
        `Refund with cancel requires a FULL refund: ${outstanding - dto.amount} would still be outstanding after this partial refund of ${dto.amount}. Refund the full outstanding balance to cancel atomically.`,
      );
    }

    // A cancel-with-refund cancels the dispatch WITH ITS COURIER first (the
    // eligibility check + the courier push run BEFORE the transaction; the
    // dispatch rows flip inside it). A courier failure aborts everything —
    // the order, the refund and the dispatch stay exactly as they were.
    // A plain refund (no cancel) keeps the old rule: never touch a dispatched
    // order without cancelling its booking.
    let dispatchPlan: DispatchCancelPlan | null = null;
    if (dto.cancelToo && this.dispatchCancel) {
      dispatchPlan = await this.dispatchCancel.prepare(dto.orderId, recordedBy);
    } else {
      await this.assertNoActiveDispatches(dto.orderId);
    }

    // D-B: explicit source rows (payment-list selection). Validated BEFORE any
    // write — same order, PAID-only, per-row remainder cap. The requested total
    // is distributed across the rows in the given order (first row first); a
    // repeated refund of the same row 400s via the cap. The legacy single
    // `sourcePaymentId` (exchange flow) goes through the same validation.
    let allocations:
      | {
          paymentId: string;
          amount: number;
          gatewayCode?: string | null;
          accountId?: string | null;
          account?: string | null;
        }[]
      | undefined;
    const explicitIds = dto.sourcePaymentIds?.length
      ? [...new Set(dto.sourcePaymentIds)]
      : dto.sourcePaymentId
        ? [dto.sourcePaymentId]
        : undefined;
    if (explicitIds) {
      allocations = await this.resolveSourceAllocations(
        dto.orderId,
        dto.amount,
        explicitIds,
      );
    }

    // Traceability: pin the refund to the specific collection it reverses, so
    // the money can be followed back to the payment row rather than to an order
    // total. Oldest first, so partial refunds consume payments in order.
    let sourcePaymentId = dto.sourcePaymentId;
    if (!sourcePaymentId && !allocations) {
      const alreadyRefundedPayments = await pinned.repository.many(
        pinned.tenantId,
        'Refund',
        [
          ['orderId', 'eq', dto.orderId],
          ['status', 'eq', 'completed'],
          ['sourcePaymentId', 'notNull'],
        ],
        { select: ['sourcePaymentId'] },
      );
      const consumed = new Set(
        alreadyRefundedPayments.map((r) => r.sourcePaymentId),
      );
      const candidate = await pinned.repository.one(
        pinned.tenantId,
        'Payment',
        [
          ['orderId', 'eq', dto.orderId],
          ['status', 'eq', 'PAID'],
        ],
        { orderBy: [['createdAt', 'asc']], select: ['id'] },
      );
      sourcePaymentId =
        candidate && !consumed.has(candidate.id) ? candidate.id : undefined;
    }

    // Owner spec 2026-10-30: a refund slice pinned to a source payment goes
    // back through THAT payment's channel and account — the negative ledger
    // row carries the source row's gateway + settlement account, never a
    // staff-typed substitute. The unpinned single slice resolves its source
    // the same way (the traceability pin above). Fail-soft: if the lookup
    // is unavailable the slice keeps the call-level resolution, exactly as
    // before this change.
    const singleSource =
      !allocations && sourcePaymentId
        ? await pinned.repository.one(
            pinned.tenantId,
            'Payment',
            [['id', 'eq', sourcePaymentId]],
            { select: ['gatewayCode', 'accountId', 'account'] },
          )
        : null;

    // Single $transaction: Refund row(s) + negative ledger row(s) (+ optional
    // atomic Cancelled transition) commit together or not at all — a refund
    // must never exist without its ledger mirror, and vice versa. Every refund
    // also leaves a timeline entry (previously only cancelToo refunds did).
    const isBulk = !!allocations && allocations.length > 1;
    // Phase 2: the mirror of each refund's original receipt is posted AFTER
    // this transaction commits (never inside it — the journal service owns its
    // own entry transaction). Collected here so bulk allocations each get their
    // own mirror on their own source row.
    const refundMirrors: {
      paymentId: string;
      sourcePaymentId: string | null;
    }[] = [];
    const refund = await pinned.repository.write(
      pinned.tenantId,
      async (tx) => {
      // Race guard (audit 2026-12-09): the outstanding check above ran
      // OUTSIDE this transaction with no lock, so two concurrent refunds
      // (or a refund racing a payment verify) could both pass it and
      // over-refund past what was collected. Lock the order row — the
      // same lock payments.create/verify take — then re-read the ledger
      // and re-apply the cap under the lock before any write.
      {
        await tx.query(
          'SELECT id FROM "Order" WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [pinned.tenantId, dto.orderId],
        );
        const [paidNow, legacyNow] = [
          await tx.aggregate(
            'Payment',
            [
              ['orderId', 'eq', dto.orderId],
              ['status', 'eq', 'PAID'],
            ],
            { sum: ['amount'] },
          ),
          await tx.aggregate(
            'Refund',
            [
              ['orderId', 'eq', dto.orderId],
              ['status', 'in', ['approved', 'completed']],
              ['method', 'isNull'],
            ],
            { sum: ['amount'] },
          ),
        ];
        const outstandingNow = round2(
          Number(paidNow._sum.amount || 0) - Number(legacyNow._sum.amount || 0),
        );
        if (dto.amount > outstandingNow) {
          throw new BadRequestException(
            `Refund amount (${dto.amount}) exceeds the amount actually paid less prior refunds (outstanding refundable: ${outstandingNow})`,
          );
        }
        if (dto.cancelToo && dto.amount < outstandingNow) {
          throw new BadRequestException(
            `Refund with cancel requires a FULL refund: ${outstandingNow - dto.amount} would still be outstanding after this partial refund of ${dto.amount}. Refund the full outstanding balance to cancel atomically.`,
          );
        }
      }
      const createdRefunds: any[] = [];
      const refundEntries: any[] = [];
      const at = new Date().toISOString();
      // Timeline `performedBy` convention is the staff EMAIL (orders.service
      // writes user.email; the admin UserBadge resolves emails/ids to a
      // name). The `staff:<userId>` tag belongs ONLY on Payment.recordedBy —
      // using it here rendered the raw tag as the actor on refund/cancel
      // timeline entries (owner report 2026-10-31).
      const actor = actorEmail || 'system';

      const writeRefundSlice = async (
        amount: number,
        pinId?: string,
        source?: {
          gatewayCode?: string | null;
          accountId?: string | null;
          account?: string | null;
        } | null,
      ) => {
        // Per-slice channel/account (owner spec 2026-10-30): a pinned slice
        // refunds through its source payment's gateway + account; only an
        // unpinned slice falls back to the call-level resolution.
        const sliceGatewayCode = source?.gatewayCode || refundGatewayCode;
        const sliceAccountId = source?.accountId ?? refundAccountId;
        const sliceMethod = source?.account || dto.method;
        const createdRow = await tx.create('Refund', {
          orderId: dto.orderId,
          amount,
          method: sliceMethod,
          reason: dto.reason,
          notes: dto.notes,
          // Exchange-sourced refunds carry their lineage so the money is
          // traceable back to the exchange that produced it.
          ...(dto.exchangeOrderId
            ? { exchangeOrderId: dto.exchangeOrderId }
            : {}),
          ...(pinId ? { sourcePaymentId: pinId } : {}),
        });
        const created = await this.withRefundIncludes(tx, createdRow);
        // Include parity: create include selected order.displayId only.
        if (created.order) {
          created.order = { displayId: created.order.displayId };
        }

        // Negative ledger mirror. PAID-direct (never PENDING): a refund is a
        // staff-verified money movement by construction — created through an
        // approve_payments-guarded endpoint — not a customer submission awaiting
        // verification. Routing it through PENDING would understate the ledger
        // (every reader sums Σ PAID) and strand the very refund that is
        // supposed to unblock cancellation.
        const refundPayment = await tx.create('Payment', {
          orderId: dto.orderId,
          gatewayCode: sliceGatewayCode,
          amount: -amount,
          accountId: sliceAccountId,
          account: sliceMethod,
          status: 'PAID',
          notes: dto.reason,
          recordedBy: recordedBy ? `staff:${recordedBy}` : undefined,
          submittedBy: recordedBy ? `staff:${recordedBy}` : undefined,
          recordedAt: new Date(),
        });
        refundMirrors.push({
          paymentId: refundPayment.id,
          sourcePaymentId: pinId ?? null,
        });

        refundEntries.push({
          type: 'refund',
          amount,
          method: sliceMethod,
          reason: dto.reason,
          ...(pinId ? { sourcePaymentId: pinId } : {}),
          timestamp: at,
          performedBy: actor,
        });
        createdRefunds.push(created);
      };

      if (allocations?.length) {
        for (const alloc of allocations) {
          await writeRefundSlice(alloc.amount, alloc.paymentId, alloc);
        }
      } else {
        await writeRefundSlice(dto.amount, sourcePaymentId, singleSource);
      }

      const current = Array.isArray(order.timeline)
        ? [...(order.timeline as any[])]
        : [];

      // Atomic cancel-too: same tx moves the order to Cancelled (status
      // lookup by name, like cancelByCustomer) with timeline entries for
      // BOTH the refund(s) and the cancel. cancelToo=false refunds only.
      if (dto.cancelToo) {
        const cancelled = await tx.one('OrderStatus', [
          ['name', 'eq', 'Cancelled'],
        ]);
        if (!cancelled) {
          throw new BadRequestException('Cancelled status not configured');
        }
        current.push(...refundEntries, {
          status: 'Cancelled',
          timestamp: at,
          note: `Cancelled atomically with refund (${dto.reason})`,
          performedBy: actor,
        });
        await tx.update('Order', dto.orderId, {
          statusId: cancelled.id,
          paymentStatus: 'REFUNDED',
          timeline: current as any,
        });
        // Shared cancellation release — same routine as the plain cancel
        // path. Inside the SAME transaction: an order can never commit as
        // Cancelled while its managed/physical reservation stays held.
        // Idempotent, so a client retry cannot release twice.
        await this.cancelReturnStock.releaseForCancellation({
          orderId: dto.orderId,
          performedBy: recordedBy,
          // Unreachable: cancelToo returns via the cancel-too repo
          // above. Kept for shape parity with the Prisma closure.
          tx: tx as any,
        });
        // The dispatch is cancelled with the courier in the SAME transaction
        // as the refund + the order cancel (the courier push already
        // succeeded above). After the order write: that write REPLACES the
        // timeline column, so the audit entry is appended last.
        if (dispatchPlan) {
          await this.dispatchCancel!.apply(tx as any, dispatchPlan, recordedBy);
        }
      } else {
        current.push(...refundEntries);
        await tx.update('Order', dto.orderId, {
          timeline: current as any,
        });
      }

        return isBulk ? createdRefunds : createdRefunds[0];
      },
    );

    if (dto.targetStatusId && !dto.cancelToo) {
      const targetStatus = await pinned.repository.one(
        pinned.tenantId,
        'OrderStatus',
        [['id', 'eq', dto.targetStatusId]],
      );
      if (!targetStatus) throw new BadRequestException('Invalid target status');

      const allRefunds = await pinned.repository.many(
        pinned.tenantId,
        'Refund',
        [
          ['orderId', 'eq', dto.orderId],
          ['status', 'in', ['completed', 'approved']],
        ],
        { select: ['amount'] },
      );
      const totalRefunded = allRefunds.reduce(
        (sum, r) => sum + Number(r.amount),
        0,
      );
      const isFullRefund = totalRefunded >= Number(order.total);

      // A target status of Cancelled is another order-cancel entry point:
      // the status write and the shared managed+physical release must commit
      // atomically, exactly like cancelToo.
      if (targetStatus.name === 'Cancelled') {
        // Status flip + stock release in ONE pinned tx via the
        // packet28-A restore leaf (same closure the Prisma
        // $transaction provided).
        await pinned.repository.write(pinned.tenantId, async (ops) => {
          await ops.update('Order', dto.orderId, {
            statusId: dto.targetStatusId,
            paymentStatus: isFullRefund ? 'REFUNDED' : 'PARTIAL_REFUNDED',
          });
          await restoreForOrderInTx(ops as any, pinned.tenantId, {
            orderId: dto.orderId,
            referencePrefix: 'cancel',
            performedBy: recordedBy,
          });
        });
      } else {
        await pinned.repository.update(pinned.tenantId, 'Order', dto.orderId, {
          statusId: dto.targetStatusId,
          paymentStatus: isFullRefund ? 'REFUNDED' : 'PARTIAL_REFUNDED',
        });
      }
    }

    await this.afterRefundCreate(dto.orderId, refundMirrors);
    return refund;
  }

  /** Post-commit legs, identical on both paths (never in the tx). */
  private async afterRefundCreate(
    orderId: string,
    refundMirrors: { paymentId: string; sourcePaymentId: string | null }[],
  ): Promise<void> {
    this.publishRefund('refund_created', undefined, orderId);
    await this.invalidateAnalytics();
    // Refund changes the outstanding collectable (Feature A, resilient).
    await this.refreshCodAlert(orderId);
    // Phase 2: post each refund's journal — the mirror image of the original
    // receipt, on the original's contra account (see PaymentJournalService).
    for (const mirror of refundMirrors) {
      await this.paymentJournal?.tryPostRefundMirror(
        mirror.paymentId,
        mirror.sourcePaymentId,
      );
    }
  }

  /**
   * D-B: validate explicit source rows and split the requested total across
   * them in the given order (first row first). 400s on unknown ids,
   * cross-order ids, non-PAID rows, or an over-remainder total. The per-row
   * remainder (row.amount − Σ non-rejected refunds by sourcePaymentId) also
   * makes a repeated refund of the same row a 400 — the remainder is already
   * consumed, so the cap rejects it (idempotent double-refund block).
   */
  private async resolveSourceAllocations(
    orderId: string,
    total: number,
    ids: string[],
  ): Promise<
    {
      paymentId: string;
      amount: number;
      gatewayCode?: string | null;
      accountId?: string | null;
      account?: string | null;
    }[]
  > {
    const pinned = this.pinned();
    const rows = await pinned.repository.many(
      pinned.tenantId,
      'Payment',
      [['id', 'in', ids]],
      {
        select: [
          'id',
          'orderId',
          'status',
          'amount',
          'gatewayCode',
          'accountId',
          'account',
        ],
      },
    );
    if (rows.length !== ids.length) {
      throw new BadRequestException(
        'One or more source payments were not found.',
      );
    }
    for (const row of rows) {
      if (row.orderId !== orderId) {
        throw new BadRequestException(
          'All source payments must belong to the same order.',
        );
      }
      if ((row.status as string) !== 'PAID') {
        throw new BadRequestException(
          'pending rows must be approved or failed first — only PAID payment rows can be refunded.',
        );
      }
    }
    const remainders = new Map<string, number>();
    let totalRemainder = 0;
    for (const row of rows) {
      const agg = await pinned.repository.aggregate(
        pinned.tenantId,
        'Refund',
        [
          ['sourcePaymentId', 'eq', row.id],
          ['status', 'in', ['pending', 'approved', 'completed']],
        ],
        { sum: ['amount'] },
      );
      const remainder = round2(
        Number(row.amount) - Number((agg._sum as any)?.amount || 0),
      );
      remainders.set(row.id, remainder);
      totalRemainder = round2(totalRemainder + remainder);
    }
    if (total > totalRemainder) {
      throw new BadRequestException(
        `Refund amount (${total}) exceeds the remaining refundable amount for the selected payment rows (remainder: ${totalRemainder}).`,
      );
    }
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const allocations: {
      paymentId: string;
      amount: number;
      gatewayCode?: string | null;
      accountId?: string | null;
      account?: string | null;
    }[] = [];
    let remaining = total;
    for (const id of ids) {
      if (remaining <= 0) break;
      const take = round2(Math.min(remainders.get(id) ?? 0, remaining));
      if (take > 0) {
        const src = rowById.get(id);
        allocations.push({
          paymentId: id,
          amount: take,
          gatewayCode: src?.gatewayCode,
          accountId: src?.accountId,
          account: src?.account,
        });
        remaining = round2(remaining - take);
      }
    }
    return allocations;
  }

  private async assertNoActiveDispatches(orderId: string): Promise<void> {
    const pinned = this.pinned();
    const activeDispatch = await pinned.repository.one(
      pinned.tenantId,
      'Dispatch',
      [
        ['orderId', 'eq', orderId],
        ['status', 'ne', 'CANCELLED'],
      ],
    );
    if (activeDispatch) {
      throw new BadRequestException(
        `Cannot process refund while order has active dispatch (${activeDispatch.status}). Please cancel the dispatch first.`,
      );
    }
  }

  async updateStatus(
    id: string,
    dto: UpdateRefundStatusDto,
    processedBy: string,
    performedBy?: string,
  ) {
    // Packet22-B: approved/completed transitions are the money
    // closure; the repository re-checks not-found, the dispatch
    // guard and transition validity under the row lock, so no
    // Prisma pre-read may precede it. Rejected transitions keep
    // the existing flow below (pending->rejected is the separate
    // 'refunds.writes' safe leg; approved->rejected stays pinned).
    if (dto.status === 'approved' || dto.status === 'completed') {
      const drizzle = selectRefundsCreateApprove(this.flags, this.drizzleReads);
      {
        const updated = await drizzle.repository.transitionRefund(
          drizzle.tenantId,
          id,
          dto.status,
          processedBy,
          dto.notes,
        );
        await this.invalidateAnalytics();
        this.publishRefund('refund_status_changed', updated.id, updated.orderId, updated.status);
        return updated;
      }
    }
    const pinned = this.pinned();
    const refund = await pinned.repository.one(pinned.tenantId, 'Refund', [
      ['id', 'eq', id],
    ]);
    if (!refund) throw new NotFoundException('Refund not found');

    if (dto.status === 'completed') {
      await this.assertNoActiveDispatches(refund.orderId);
    }

    const allowed = VALID_TRANSITIONS[refund.status];
    if (!allowed || !allowed.includes(dto.status)) {
      throw new BadRequestException(
        `Cannot transition from "${refund.status}" to "${dto.status}". Allowed: ${allowed?.join(', ') || 'none'}`,
      );
    }

    // Packet20g SAFE leg ('refunds.writes', flag-off): pending ->
    // rejected moves no money aggregate and runs no order leg.
    // Every other transition stays Prisma pinned (money apply).
    if (refund.status === 'pending' && dto.status === 'rejected') {
      const drizzle = selectRefundsWrites(this.flags, this.drizzleReads);
      {
        const rejected = await drizzle.repository.rejectPendingRefund(
          drizzle.tenantId,
          id,
          processedBy,
          dto.notes ?? refund.notes,
        );
        await this.invalidateAnalytics();
        this.publishRefund('refund_status_changed', rejected.id, rejected.orderId, rejected.status);
        return rejected;
      }
    }

    const updated = await pinned.repository.write(
      pinned.tenantId,
      async (tx) => {
        const updatedRow = await tx.update('Refund', id, {
          status: dto.status,
          processedBy,
          processedAt: new Date(),
          notes: dto.notes ?? refund.notes,
        });
        const updated = await this.withRefundIncludes(tx, updatedRow);

        if (dto.status === 'completed') {
          const orderData = await tx.one(
            'Order',
            [['id', 'eq', updated.order.id]],
            { select: ['total'] },
          );
          const refundSum = await tx.aggregate(
            'Refund',
            [
              ['orderId', 'eq', updated.order.id],
              ['status', 'eq', 'completed'],
            ],
            { sum: ['amount'] },
          );

          const totalRefunded = round2(Number(refundSum._sum.amount || 0));
          const orderTotal = Number(orderData?.total || 0);

          await tx.update('Order', updated.order.id, {
            paymentStatus:
              totalRefunded >= orderTotal ? 'REFUNDED' : 'PARTIAL_REFUNDED',
          });
        }

        return updated;
      },
    );
    await this.invalidateAnalytics();
    this.publishRefund('refund_status_changed', updated.id, updated.orderId, updated.status);
    return updated;
  }
}
