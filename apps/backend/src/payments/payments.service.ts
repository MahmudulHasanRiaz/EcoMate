import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentStatus } from '@prisma/client';
import { CreatePaymentDto, VerifyPaymentDto } from '../orders/dto/order.dto';
import { CacheService } from '../cache/cache.service';
import { CodMismatchService } from '../cod-mismatch/cod-mismatch.service';
import { CustomerCreditService } from '../customer-credit/customer-credit.service';
import {
  PAYMENT_SETTING_KEYS,
  PaymentSettings,
  parsePaymentSettings,
  readPaymentSettings,
  resolveEffectivePaymentSettings,
} from './payment-settings';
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
import {
  PaymentsDrizzleRepository,
  type PaymentMoneyHooks,
} from './payments-drizzle.repository';
import {
  findConfiguredGateway,
  requireConfiguredGateway,
  resolvePaymentAccountId,
} from './payment-account';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { gatewayFeatureFor } from '../gateways/gateway-feature';
import { ModuleRef } from '@nestjs/core';
import { notifyBridgePaymentVerdict } from '../stores/bridge-notify';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

@Injectable()
export class PaymentsService {
  private readonly drizzleReads?: PaymentsDrizzleRepository;

  /** WS-first (ADR-010): payments + dashboard invalidation after commit. */
  private publishPayment(
    action: string,
    payment: { id: string; orderId?: string; status?: unknown },
  ): void {
    publishTenantTopics(this.tenantEvents, ['payments', 'dashboard'], {
      action,
      id: payment.id,
      orderId: payment.orderId,
      status: payment.status != null ? String(payment.status) : undefined,
    });
  }

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly cache?: CacheService,
    // Shared COD alert recompute (Feature A). Optional so existing unit
    // tests that build PaymentsService without it keep working.
    @Optional() private readonly codMismatch?: CodMismatchService,
    // Task 8 — marginal overpay grant. Optional for the same reason; the
    // grant call below is skipped when no credit service is wired.
    @Optional() private readonly credit?: CustomerCreditService,
    // Phase 2 — auto-journal for recorded receipts. Optional for the same
    // reason: unwired (unit tests) simply posts nothing.
    @Optional() private readonly paymentJournal?: PaymentJournalService,
    // Packaging entitlement (gateway_manual/_cod/per-provider API).
    // Global in production; optional for unit constructions.
    @Optional() private readonly featureFlags?: FeatureFlagsService,
    @Optional() private readonly moduleRef?: ModuleRef,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
    // WS-first topic publisher (ADR-010). Optional so unit constructions
    // without RealtimeModule keep working; publish is fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleReads = database
      ? new PaymentsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-G, hr-schedule pattern):
   * 'payments.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_PAYMENTS_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only (findAll,
   * getPaymentSettings, getEffectivePaymentSettings);
   * create/verify are the packet22-A money closure
   * 'payments.create-verify' below. Enabled but unwired
   * throws rather than silently serving Prisma.
   */
  private drizzleRead(): {
    repository: PaymentsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('payments.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "payments.reads" is enabled but ' +
          'DatabaseService is not wired into PaymentsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Packet22-A money closure selection:
   * 'payments.create-verify' (granular; coordinator registers
   * it + env companions at integration, with
   * requires: ['customer-credit.grant-spend'] because the
   * marginal-overpay grant joins this tx — unknown keys never
   * enable, fail-to-Prisma until then). Enabled but unwired
   * throws, never silent Prisma.
   */
  private drizzleCreateVerify(): {
    repository: PaymentsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    const key = 'payments.create-verify' as ClosureKey;
    if (!this.flags?.isClosureEnabled(key, tenantId)) return null;
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "payments.create-verify" is enabled but ' +
          'DatabaseService is not wired into PaymentsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /** Cross-service legs for the Drizzle money tx. */
  private moneyHooks(tenantId: string): PaymentMoneyHooks {
    return {
      assertGatewayFeature: (gateway) => {
        if (!this.featureFlags) return;
        const feature = gatewayFeatureFor({
          code: gateway.code,
          type: gateway.type,
        });
        if (!this.featureFlags.canUse(feature)) {
          throw new ForbiddenException({
            statusCode: 403,
            code: 'FEATURE_NOT_INCLUDED',
            feature,
            message: `Feature "${feature}" is not included in your plan`,
          });
        }
      },
      grant: this.credit
        ? (tx, args) =>
            this.credit!.grantFromOverpaymentDrizzle(tx, tenantId, args)
        : undefined,
    };
  }

  /**
   * Post-dispatch COD alert refresh. Resilient — mirrors invalidateAnalytics:
   * an alert failure must never break the payment mutation.
   */
  private async refreshCodAlert(orderId: string): Promise<void> {
    try {
      await this.codMismatch?.recompute(orderId);
    } catch {
      /* alert failure must not fail payments */
    }
  }

  /**
   * Business analytics freshness (P2 §6): payment rows feed L3 cash and the
   * gateway-fee line, so every payment mutation drops `analytics:*` eagerly.
   * No-op when no cache is wired. Resilient — never breaks the mutation.
   */
  private async invalidateAnalytics(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must not fail payments */
    }
  }

  async findAll(query: {
    page?: number;
    perPage?: number;
    gatewayCode?: string;
    status?: string;
    orderId?: string;
    /**
     * D-B: staff search by order NUMBER (displayId, e.g. ORD-260818-0013).
     * Resolved displayId→orderId via the order lookup; an unknown number is a
     * 404, never an empty-but-200 list. Takes precedence over orderId.
     */
    orderNumber?: string;
  }) {
    const page = query.page || 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(query.perPage ?? 10) || 10));
    const drizzle = this.drizzleRead();
    const drizzleRead = async (
      repository: PaymentsDrizzleRepository,
      tenantId: string,
    ) => {
      const read = await repository.listPayments(tenantId, {
        page,
        perPage,
        gatewayCode: query.gatewayCode,
        status: query.status,
        orderId: query.orderId,
        orderNumber: query.orderNumber,
      });
      if (!read)
        throw new NotFoundException(
          `Order ${query.orderNumber} not found`,
        );
      return {
        data: read.data,
        meta: {
          total: read.total,
          page,
          perPage,
          totalPages: Math.ceil(read.total / perPage),
        },
      };
    };
    if (drizzle) {
      return drizzleRead(drizzle.repository, drizzle.tenantId);
    }
    // Packet40-B shadow dual-read (payments.reads, read-only list;
    // create/verify money closure is never dual-executed): Prisma
    // live truth, Drizzle detached compare. OFF = direct Prisma.
    const prismaRead = async () => {
    const where: any = {};
    if (query.gatewayCode) where.gatewayCode = query.gatewayCode;
    // D-C actuals-only ledger: legacy cash/UNPAID placeholders are
    // VOID-marked by migration (never deleted). The list shows real rows
    // only — VOID is excluded by default, auditable via status=VOID.
    if (query.status) where.status = query.status;
    else where.status = { not: PaymentStatus.VOID };
    if (query.orderNumber) {
      const order = await this.prisma.order.findFirst({
        where: { displayId: query.orderNumber },
        select: { id: true },
      });
      if (!order)
        throw new NotFoundException(
          `Order ${query.orderNumber} not found`,
        );
      where.orderId = order.id;
    } else if (query.orderId) where.orderId = query.orderId;
    const [data, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { createdAt: 'desc' },
        include: {
          order: { select: { displayId: true } },
          verifier: { select: { id: true, firstName: true, lastName: true } },
          // D-B: Refunded badge is DERIVED from Refund.sourcePaymentId links —
          // no schema change, just the link rows for the remainder math.
          sourceRefunds: {
            select: { id: true, amount: true, status: true },
          },
        },
      }),
      this.prisma.payment.count({ where }),
    ]);
    // B (owner-locked): resolve `staff:<userId>` recordedBy tags to the same
    // user shape as `verifier` so the admin can render the shared user chip
    // (click → profile) instead of a raw `staff 2f444b5a` code. The raw tag
    // stays on the row for audit.
    const staffIds = [
      ...new Set(
        data
          .map((p) => p.recordedBy)
          .filter((r): r is string => !!r && r.startsWith('staff:'))
          .map((r) => r.slice('staff:'.length)),
      ),
    ];
    const recorders = staffIds.length
      ? await this.prisma.userProfile.findMany({
          where: { id: { in: staffIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const recorderById = new Map(recorders.map((u) => [u.id, u]));
    return {
      data: data.map((p) => ({
        ...p,
        recorder:
          p.recordedBy && p.recordedBy.startsWith('staff:')
            ? recorderById.get(p.recordedBy.slice('staff:'.length)) ?? null
            : null,
      })),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'payments.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => drizzleRead(repo, tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async getPaymentSettings(): Promise<PaymentSettings> {
    const keys = ['payments.staffAutoVerified', 'payments.editAllowed'];
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.systemSetting.findMany({
        where: { key: { in: keys } },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const rows = drizzle
      ? await drizzle.repository.paymentSettingRows(drizzle.tenantId, keys)
      : await (shadowReadOrNull(
          this.shadow,
          'payments.reads',
          tenantId,
          prismaRead,
          repo && tenantId
            ? () => repo.paymentSettingRows(tenantId, keys)
            : null,
        ) ?? prismaRead());
    return parsePaymentSettings(rows ?? []);
  }

  /**
   * D (owner-locked): the canonical effective-settings read for the admin —
   * global defaults + per-gateway tri-state overrides + resolved effective
   * values, so every surface (settings page, order edit gate, record-payment
   * forms) computes the same answer without duplicating the resolution.
   */
  async getEffectivePaymentSettings() {
    const drizzle = this.drizzleRead();
    let global: PaymentSettings;
    let gateways: Array<{
      code: string;
      name: string;
      type: string;
      staffAutoVerifiedOverride: boolean | null;
      editAllowedOverride: boolean | null;
    }>;
    if (drizzle) {
      const inputs = await drizzle.repository.effectiveSettingsInputs(
        drizzle.tenantId,
        PAYMENT_SETTING_KEYS,
      );
      global = parsePaymentSettings(inputs.settingRows);
      gateways = inputs.gateways;
    } else {
      global = await readPaymentSettings(this.prisma);
      gateways = await this.prisma.paymentGateway.findMany({
        select: {
          code: true,
          name: true,
          type: true,
          staffAutoVerifiedOverride: true,
          editAllowedOverride: true,
        },
        orderBy: { sortOrder: 'asc' },
      });
    }
    return {
      global,
      gateways: gateways.map((g) => ({
        ...g,
        effective: {
          staffAutoVerified:
            g.staffAutoVerifiedOverride ?? global.staffAutoVerified,
          editAllowed: g.editAllowedOverride ?? global.editAllowed,
        },
      })),
    };
  }

  async create(
    orderId: string,
    dto: CreatePaymentDto,
    opts?: { userId?: string; token?: string; isStaff?: boolean },
  ) {
    // Manual-payment idempotency (audit P1-3): a retry/double-submit
    // carrying the same transactionId (or client idempotencyKey, stored
    // namespaced in transactionId when no txn id was supplied) returns
    // the original ledger row instead of inserting a second one. The
    // in-transaction recheck below closes the concurrent race on the
    // Prisma path (order row lock); this pre-check covers sequential
    // retries on every path, including the Drizzle closure.
    const dedupeTxnId =
      dto.transactionId?.trim() ||
      (dto.idempotencyKey?.trim()
        ? `idem:${dto.idempotencyKey.trim()}`
        : undefined);
    if (dedupeTxnId) {
      const existing = await this.prisma.payment.findFirst({
        where: {
          orderId,
          gatewayCode: dto.gatewayCode,
          transactionId: dedupeTxnId,
          status: { not: PaymentStatus.VOID },
        },
      });
      if (existing) {
        if (Number(existing.amount) !== Number(dto.amount)) {
          throw new ConflictException(
            'A payment with this transaction ID already exists with a different amount',
          );
        }
        return existing;
      }
      if (!dto.transactionId?.trim()) {
        dto = { ...dto, transactionId: dedupeTxnId };
      }
    }
    const drizzle = this.drizzleCreateVerify();
    if (drizzle) {
      const created = await drizzle.repository.createPayment(
        drizzle.tenantId,
        { orderId, ...dto, ...opts },
        this.moneyHooks(drizzle.tenantId),
      );
      await this.invalidateAnalytics();
      await this.refreshCodAlert(orderId);
      await this.paymentJournal?.tryPostOrderPayment(created.id);
      this.publishPayment('created', created);
      return created;
    }
    const created = await this.prisma.$transaction(async (tx) => {
      // Lock the order row first — prevents concurrent payment insert races
      await tx.$queryRawUnsafe(
        'SELECT id FROM "Order" WHERE id = $1 FOR UPDATE',
        orderId,
      );

      const order = await tx.order.findFirstOrThrow({
        where: { id: orderId },
        include: { payments: true },
      });

      // Staff acting on any order are exempt from the ownership gate (the
      // exemption is context-bound to an authenticated staff actor, mirroring
      // the Q3 order-create exemption). Customers/guests keep the gate as-is.
      const isStaff = !!opts?.isStaff;
      const ownsOrder = opts?.userId && order.customerId === opts.userId;
      const hasValidToken = opts?.token && order.viewToken === opts.token;
      if (!isStaff && !ownsOrder && !hasValidToken) {
        throw new NotFoundException('Order not found');
      }

      // Idempotency recheck under the order lock (see create() head):
      // same txn id already recorded -> return it, never double-insert.
      // Without any txn/key, an identical positive entry by the same
      // actor within 10s is treated as a double-submit.
      {
        const actor = isStaff && opts?.userId ? `staff:${opts.userId}` : null;
        const duplicate = (order.payments ?? []).find((p: any) => {
          if (p.status === PaymentStatus.VOID) return false;
          if (p.gatewayCode !== dto.gatewayCode) return false;
          if (Number(p.amount) !== Number(dto.amount)) return false;
          if (dedupeTxnId) return p.transactionId === dedupeTxnId;
          return (
            Number(dto.amount) > 0 &&
            actor !== null &&
            p.recordedBy === actor &&
            Date.now() - new Date(p.createdAt ?? p.recordedAt).getTime() <
              10_000
          );
        });
        if (duplicate) return duplicate;
      }

      // Append-only ledger: zero is never a payment; negatives are
      // corrections/refunds and must carry a reason (never silent).
      const paymentAmount = Number(dto.amount);
      if (
        !Number.isFinite(paymentAmount) ||
        paymentAmount === 0 ||
        Math.abs(paymentAmount * 100 - Math.round(paymentAmount * 100)) >=
          1e-9
      ) {
        throw new BadRequestException(
          'Payment amount must be a non-zero amount with at most 2 decimal places',
        );
      }
      if (paymentAmount < 0 && !(dto.notes && dto.notes.trim())) {
        throw new BadRequestException(
          'Reason (notes) is required for correction/refund entries',
        );
      }

      // Overpayment is ALLOWED (append-only ledger; Task 8 grants the excess
      // as customer credit). No remaining-balance throw here.

      if (
        order.paymentOptionType === 'PARTIAL_PAYMENT' &&
        order.partialAmount &&
        order.payments.length === 0
      ) {
        const requiredPartial = Number(order.partialAmount);
        if (paymentAmount < requiredPartial) {
          throw new BadRequestException(
            `Initial payment for partial payment order must be at least ৳${requiredPartial}`,
          );
        }
      }

      // S1/S2 settings (seeded in prisma/seed.ts; code defaults match).
      // D (owner-locked): per-gateway tri-state override wins over the global
      // default — resolve for THIS gateway.
      const settings = await resolveEffectivePaymentSettings(
        tx as any,
        dto.gatewayCode,
      );

      // Part 3: staff writes validate gatewayCode against the configured set
      // — no silent "treat as manual". Customer paths keep legacy tolerance.
      let gateway: { type?: string; accountId?: string | null } | null = null;
      try {
        gateway = isStaff
          ? await requireConfiguredGateway(tx as any, dto.gatewayCode)
          : await findConfiguredGateway(tx as any, dto.gatewayCode);
      } catch (err) {
        if (isStaff) throw err;
        gateway = null;
      }
      const isManual = !gateway || gateway.type === 'manual';
      // Packaging gate: recording a NEW payment on a gateway the tenant
      // is not entitled to fails closed. Corrections/refunds (negative
      // amounts) stay allowed so history can always be settled.
      if (this.featureFlags && paymentAmount > 0) {
        const feature = gatewayFeatureFor({
          code: (gateway as any)?.code ?? dto.gatewayCode,
          type: gateway?.type,
        });
        if (!this.featureFlags.canUse(feature)) {
          throw new ForbiddenException({
            statusCode: 403,
            code: 'FEATURE_NOT_INCLUDED',
            feature,
            message: `Feature "${feature}" is not included in your plan`,
          });
        }
      }

      // Part 3: stamp the gateway's mapped settlement account unless the
      // client supplied an eligible one. A supplied-but-ineligible id 400s.
      const accountId = await resolvePaymentAccountId(tx as any, {
        accountId: dto.accountId,
        gatewayAccountId: gateway?.accountId,
      });

      if (isManual && !isStaff && !accountId && !(dto.account && dto.account.trim())) {
        throw new BadRequestException(
          'Account is required for manual gateway payments',
        );
      }

      // Staff entries skip the verification queue when S1 is ON (PAID
      // directly + verifiedBy/At). Everything else stays PENDING; the live
      // API-callback path (non-manual type) stays auto-verified as before.
      const autoVerified = isStaff && settings.staffAutoVerified;
      const status = isManual
        ? autoVerified
          ? PaymentStatus.PAID
          : PaymentStatus.PENDING
        : PaymentStatus.PAID;

      // txnId is required exactly when the entry will sit PENDING
      // (customer-submitted always; staff when S1 OFF), optional otherwise.
      if (
        status === PaymentStatus.PENDING &&
        !(dto.transactionId && dto.transactionId.trim())
      ) {
        throw new BadRequestException(
          'Transaction ID is required for payments awaiting verification',
        );
      }

      // B: how this row got PAID — 'auto' (S1 staff auto-verify, or an API
      // gateway that settles without human review). PENDING rows stay null.
      const verificationSource =
        status === PaymentStatus.PAID ? 'auto' : null;

      const created = await tx.payment.create({
        data: {
          orderId,
          gatewayCode: dto.gatewayCode,
          amount: dto.amount,
          accountId,
          account: dto.account,
          transactionId: dto.transactionId,
          screenshot: dto.screenshot,
          notes: dto.notes,
          status,
          ...(autoVerified && opts?.userId
            ? { verifiedBy: opts.userId, verifiedAt: new Date() }
            : {}),
          verificationSource,
          recordedBy:
            isStaff && opts?.userId ? `staff:${opts.userId}` : null,
          submittedBy:
            isStaff && opts?.userId
              ? `staff:${opts.userId}`
              : order.customerId
                ? `customer:${order.customerId}`
                : null,
          // D4: server-set, always. Any client-sent recordedAt is ignored
          // (never read — the DTO does not even declare the field).
          recordedAt: new Date(),
        },
      });

      // Task 8 — marginal overpay grant, SAME $transaction (atomic with the
      // payment row). paidBefore counts PAID rows only, matching the shared
      // recompute's coverage (Σ PAID amount + Σ appliedCreditAmount); the
      // service grants excessAfter − excessBefore so each payment grants only
      // its own marginal overpay. Guest orders (no customerId) never grant.
      // The grant does NOT change paidTotal, so the recompute below (which
      // fires once, after commit) needs no second call here.
      if (order.customerId && this.credit) {
        // Paisa-exact: sum integer paisa, never float taka.
        const paidBefore =
          (order.payments ?? [])
            .filter((p: any) => p.status === PaymentStatus.PAID)
            .reduce(
              (s: number, p: any) => s + Math.round(Number(p.amount) * 100),
              0,
            ) / 100;
        await this.credit.grantFromOverpayment(tx, {
          customerId: order.customerId,
          orderId,
          paymentId: created.id,
          orderTotal: Number(order.total),
          paidBefore,
          newAmount: paymentAmount,
          isPaid: created.status === PaymentStatus.PAID,
        });
      }

      return created;
    });
    await this.invalidateAnalytics();
    await this.refreshCodAlert(orderId);
    // Phase 2: post the receipt AFTER the payment transaction commits — same
    // ordering the COD settlement uses. Idempotent, never throws, and a COD
    // receipt is skipped inside the service (the settlement posts that leg).
    await this.paymentJournal?.tryPostOrderPayment(created.id);
    this.publishPayment('created', created);
    return created;
  }

  async verify(id: string, dto: VerifyPaymentDto, userId: string) {
    const drizzle = this.drizzleCreateVerify();
    if (drizzle) {
      const updated = await drizzle.repository.verifyPayment(
        drizzle.tenantId,
        {
          id,
          status: dto.status,
          notes: dto.notes,
          feeAmount: dto.feeAmount,
          userId,
        },
        this.moneyHooks(drizzle.tenantId),
      );
      await this.invalidateAnalytics();
      await this.refreshCodAlert(updated.orderId);
      notifyBridgePaymentVerdict(
        this.moduleRef,
        updated.orderId,
        dto.status === PaymentStatus.PAID ? 'paid' : 'rejected',
      );
      if (updated.status === PaymentStatus.PAID) {
        await this.paymentJournal?.tryPostOrderPayment(updated.id);
      } else {
        await this.paymentJournal?.tryReverseOrderPayment(
          updated.id,
          `payment status set to ${updated.status}`,
        );
      }
      this.publishPayment('verified', updated);
      return updated;
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findFirst({ where: { id } });
      if (!payment) throw new NotFoundException('Payment not found');

      // VOID rows are terminal (D-C actuals-only ledger placeholders) — they
      // can never be resurrected to PAID via verify.
      if ((payment as any).status === PaymentStatus.VOID) {
        throw new BadRequestException('VOID payments cannot be verified (void rows are terminal)');
      }

      // SECURITY (2026-10-25, F24): the DTO's @IsEnum accepted ANY
      // PaymentStatus, so a verify call could stamp REFUNDED/CANCELLED/
      // PARTIAL_* directly — bypassing the refund path's caps, mirrors
      // and audit. Verification only ever approves or rejects.
      if (
        dto.status !== PaymentStatus.PAID &&
        dto.status !== PaymentStatus.FAILED
      ) {
        throw new BadRequestException(
          'Only PAID or FAILED can be set via verification (refunds use the refund path)',
        );
      }

      // Self-approve block (Task 6): recordedBy is `staff:<userId>` for
      // staff entries (null for customer-submitted), verifiedBy is the raw
      // userId — same id space, so a direct comparison is exact.
      if (payment.recordedBy === `staff:${userId}`) {
        throw new ForbiddenException('Staff cannot approve their own entry');
      }

      // Lock the order row — prevents concurrent verify races on order status
      await tx.$queryRawUnsafe(
        'SELECT id FROM "Order" WHERE id = $1 FOR UPDATE',
        payment.orderId,
      );

      const updated = await tx.payment.update({
        where: { id },
        data: {
          status: dto.status,
          verifiedBy: userId,
          verifiedAt: new Date(),
          // B: a human clicked approve/reject — distinct from S1 auto-verify.
          verificationSource: 'manual',
          notes: dto.notes ?? payment.notes,
          // Analytics cost capture (P2 §3.2): gateway fee for THIS payment
          // row. P&L counts it only while the row is PAID, so PAID→FAILED
          // drops it structurally (F3-safe).
          ...(dto.feeAmount !== undefined ? { feeAmount: dto.feeAmount } : {}),
        },
      });

      // Always recalculate order payment status (handles PAID→FAILED rollback too)
      const paidAgg = await tx.payment.aggregate({
        where: { orderId: payment.orderId, status: PaymentStatus.PAID },
        _sum: { amount: true },
      });
      const totalPaid = Number(paidAgg._sum.amount || 0);
      const orderData = await tx.order.findFirst({
        where: { id: payment.orderId },
        select: { total: true, customerId: true },
      });
      const orderTotal = Number(orderData?.total || 0);

      // D2 — overpay via verification grants marginal credit, SAME $tx
      // (atomic with the status flip). Guarded on the REAL transition
      // PENDING→PAID: re-verify of an already-PAID row grants nothing
      // (idempotent), and non-PAID targets (FAILED) never grant. Guest
      // orders (no customerId) never grant. grantFromOverpayment clamps to
      // the marginal excess, so PAID→FAILED→PAID re-grant is bounded to
      // whatever excess is still uncovered.
      if (
        dto.status === PaymentStatus.PAID &&
        (payment as any).status !== PaymentStatus.PAID &&
        (orderData as any)?.customerId &&
        this.credit
      ) {
        const paidBefore = totalPaid - Number((payment as any).amount);
        await this.credit.grantFromOverpayment(tx, {
          customerId: (orderData as any).customerId,
          orderId: payment.orderId,
          paymentId: payment.id,
          orderTotal,
          paidBefore,
          newAmount: Number((payment as any).amount),
          isPaid: true,
        });
      }

      if (totalPaid === 0) {
        await tx.order.update({
          where: { id: payment.orderId },
          data: { paymentStatus: PaymentStatus.PAYMENT_PENDING },
        });
      } else {
        await tx.order.update({
          where: { id: payment.orderId },
          data: {
            paymentStatus:
              totalPaid >= orderTotal
                ? PaymentStatus.PAID
                : PaymentStatus.PARTIAL_PAID,
          },
        });
      }

      return updated;
    });
    await this.invalidateAnalytics();
    await this.refreshCodAlert(updated.orderId);
    // Phase 2: a payment becoming RECORDED (PENDING→PAID) posts its journal
    // here; a posted payment that stops being PAID gets a compensating entry on
    // its own accounts (append-only — the original entry is never deleted).
    // Bridge extension §3: manual-payment verdict sync-back to the
    // origin custom store (no-op for non-bridge orders).
    notifyBridgePaymentVerdict(
      this.moduleRef,
      updated.orderId,
      dto.status === PaymentStatus.PAID ? 'paid' : 'rejected',
    );
    if (updated.status === PaymentStatus.PAID) {
      await this.paymentJournal?.tryPostOrderPayment(updated.id);
    } else {
      await this.paymentJournal?.tryReverseOrderPayment(
        updated.id,
        `payment status set to ${updated.status}`,
      );
    }
    this.publishPayment('verified', updated);
    return updated;
  }
}
