import {
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentStatus } from '../database/shared-types';
import { CreatePaymentDto, VerifyPaymentDto } from '../orders/dto/order.dto';
import { CacheService } from '../cache/cache.service';
import { CodMismatchService } from '../cod-mismatch/cod-mismatch.service';
import {
  CustomerCreditService,
} from '../customer-credit/customer-credit.service';
import {
  PAYMENT_SETTING_KEYS,
  PaymentSettings,
  parsePaymentSettings,
} from './payment-settings';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import {
  PaymentsDrizzleRepository,
  type PaymentMoneyHooks,
} from './payments-drizzle.repository';

import { PaymentJournalService } from '../accounting/payment-journal.service';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { gatewayFeatureFor } from '../gateways/gateway-feature';
import { ModuleRef } from '@nestjs/core';
import { notifyBridgePaymentVerdict } from '../stores/bridge-notify';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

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

  private readonly db: LaneDPinnedClient;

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

    this.db = laneDPinned(database, prisma);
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
  } {
    const tenantId = getTenantContext()?.tenantId;
    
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
  } {
    const tenantId = getTenantContext()?.tenantId;
    const key = 'payments.create-verify' as ClosureKey;
    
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
    {
      return drizzleRead(drizzle.repository, drizzle.tenantId);
    }
  }

  async getPaymentSettings(): Promise<PaymentSettings> {
    const keys = ['payments.staffAutoVerified', 'payments.editAllowed'];
    const drizzle = this.drizzleRead();
    
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const rows = (await drizzle.repository.paymentSettingRows(drizzle.tenantId, keys));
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
    {
      const inputs = await drizzle.repository.effectiveSettingsInputs(
        drizzle.tenantId,
        PAYMENT_SETTING_KEYS,
      );
      global = parsePaymentSettings(inputs.settingRows);
      gateways = inputs.gateways;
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
      const existing = await this.db.payment.findFirst({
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
    {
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
  }

  async verify(id: string, dto: VerifyPaymentDto, userId: string) {
    const drizzle = this.drizzleCreateVerify();
    {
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
  }
}
