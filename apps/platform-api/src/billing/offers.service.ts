import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';

import { InjectPlatformDatabase, PLATFORM_PURPOSE_SYSTEM_JOBS, PlatformDatabaseService } from '../database';
import { couponValidationRows, listOffers as listOfferRows, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { createCouponWholeOpRow, moneyText, runBillingWrite } from './billing.writes.drizzle';
import { BillingService } from './billing.service';
import { SettingsService } from '../settings/settings.service';
import { applyOfferToInvoiceRow, recordRedemptionWholeOpRow, runBillingMoney, type BillingMoneyIdentity, type RecordRedemptionWholeOpResult } from './billing.money.drizzle';
import { InvoiceService } from './invoice.service';

/**
 * Offers / discounts (F3) — the full toolkit, mirroring the
 * tenant-side coupon/discount module:
 * - coupon: a code (PERCENT or FIXED) the tenant redeems.
 * - flat_campaign: a FIXED-amount, time-limited campaign (flat
 *   discount campaign), optionally scoped to plans.
 * - free_months: N free months — a 100% PERCENT coupon with a MONTHS
 *   duration (the free-months offer rides the coupon machinery, so
 *   redemption counting + plan scoping work the same way).
 * - promo: a time-limited PERCENT/FIXED promo (expiresAt required).
 *
 * All four are Coupon rows (the tenant-side module's shape); the kind
 * only decides the validation + defaults at creation. No prices are
 * invented here — the operator sets every value.
 */
export type OfferKind = 'coupon' | 'flat_campaign' | 'free_months' | 'promo';

export interface CreateOfferInput {
  kind: OfferKind;
  code: string;
  /** PERCENT (1–100) or FIXED (BDT). free_months forces PERCENT 100. */
  type: 'PERCENT' | 'FIXED';
  value: number;
  /** Free months (free_months kind) or MONTHS-duration length. */
  durationMonths?: number;
  /** Time limit (required for flat_campaign + promo). */
  expiresAt?: Date | string | null;
  /** Plan ids the offer applies to; empty = every plan. */
  planIds?: string[];
  maxRedemptions?: number | null;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Packet45-E standalone recordRedemption options: dual-path
 * identity plus the audit fields only the caller knows
 * (discount granted, invoice status after creation). Code is
 * read in-tx on the SQL path; the Prisma path uses audit.code
 * (jobs always threads it — exact Packet34-D audit shape).
 */
export interface RecordRedemptionStandaloneOptions {
  identity?: BillingMoneyIdentity;
  audit?: { code?: string; discount?: number; invoiceStatus?: string };
}

@Injectable()
export class OffersService {
  constructor(
    
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    // Optional so unit specs can construct without the full graph;
    // BillingModule always provides it in the real app. Needed for
    // the zero-total rule: a coupon that settles an invoice PAID must
    // run the same activation effects as a payment.
    @Optional() private readonly billing?: BillingService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
    // Tax + paid-effects settings snapshots for the billing.money
    // whole-op (SettingsModule is @Global). Optional for specs.
    @Optional() private readonly settings?: SettingsService,
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb,  };
  }

  /**
   * Packet45-E: standalone (no caller tx) dual-path gate, same
   * registration guard as InvoiceService.moneyIdentity — operator
   * actor, or a system job already registered for billing.money
   * (unregistered jobs keep Prisma, never a mint throw).
   */
  private moneyIdentity(
    identity?: BillingMoneyIdentity,
  ): BillingMoneyIdentity {
    if (!identity) return { systemJob: 'billing-paid-effects' };
    if ('systemJob' in identity) {
      const jobs = PLATFORM_PURPOSE_SYSTEM_JOBS[
        'billing.money'
      ] as readonly string[];
      return jobs.includes(identity.systemJob)
        ? identity
        : { systemJob: 'billing-paid-effects' };
    }
    return identity.actor?.id && identity.actor?.role
      ? identity
      : { systemJob: 'billing-paid-effects' };
  }

  async listOffers(activeOnly = false, actor?: BillingActor) {
    return withBillingRead(this.readDeps(), actor, 'listOffers', (tx) =>
      listOfferRows(tx, activeOnly),
    );
  }

  async createOffer(input: CreateOfferInput, actorId?: string, actor?: BillingActor) {
    const code = input.code.trim().toUpperCase();
    if (!code) throw new BadRequestException('Offer code is required');
    if (input.kind === 'free_months') {
      if (input.type !== 'PERCENT' || input.value !== 100) {
        throw new BadRequestException(
          'A free-months offer is a 100% PERCENT coupon',
        );
      }
      if (!input.durationMonths || input.durationMonths < 1 || input.durationMonths > 120) {
        throw new BadRequestException(
          'A free-months offer needs durationMonths between 1 and 120',
        );
      }
    }
    if (input.type === 'PERCENT' && (input.value <= 0 || input.value > 100)) {
      throw new BadRequestException('Percent offers must be between 1 and 100');
    }
    if (input.type === 'FIXED' && input.value < 0) {
      throw new BadRequestException('Fixed offers cannot be negative');
    }
    if (
      (input.kind === 'flat_campaign' || input.kind === 'promo') &&
      !input.expiresAt
    ) {
      throw new BadRequestException(
        `${input.kind === 'flat_campaign' ? 'A flat campaign' : 'A promo'} needs an expiry date`,
      );
    }
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      throw new BadRequestException('expiresAt must be a valid date');
    }
    if (expiresAt && expiresAt <= new Date()) {
      throw new BadRequestException('expiresAt must be in the future');
    }
    const duration =
      input.kind === 'free_months'
        ? 'MONTHS'
        : input.durationMonths
          ? 'MONTHS'
          : 'ONCE';
    // Packet53-E whole-op: per-code advisory lock serialises
    // the pre-check, exact valueText shared by row and D1 audit
    // in one tx (fail-closed). Prisma leg below unchanged.
    const { coupon } = await runBillingWrite(
      this.readDeps(),
      { actor },
      (result) => ({
        action: 'billing.offer.create',
        entity: 'Coupon',
        entityId: result.coupon.id,
        after: {
          code,
          kind: input.kind,
          type: input.type,
          value: result.valueText,
        },
      }),
      (tx) =>
        createCouponWholeOpRow(
          tx,
          {
            code,
            type: input.type,
            value: input.value,
            duration,
            durationMonths: input.durationMonths ?? null,
            planIds: input.planIds ?? [],
            maxRedemptions: input.maxRedemptions ?? null,
            expiresAt,
            isActive: true,
          },
          {
            preCheckExisting: true,
            conflictMessage: 'An offer with this code already exists',
          },
        ),
    );
    return coupon;
  }

  /**
   * Validate a coupon code for a tenant (and optionally a target
   * plan) WITHOUT redeeming it: active, unexpired, under the
   * redemption cap, plan-scoped, not already redeemed by this
   * tenant. Used at plan-change checkout (validate before the
   * request is filed) and again at redemption time — a code that
   * was valid at checkout but expired before the invoice was
   * created must not silently discount.
   */
  async validateCoupon(
    code: string,
    tenantId: string,
    planId?: string | null,
    opts?: { allowExpired?: boolean },
  ) {
    const normalized = code.trim().toUpperCase();
    if (!normalized) throw new BadRequestException('Coupon code is required');
    let prefetchedAlreadyRedeemed: boolean | undefined;
    let coupon: any;
    const rows = await withBillingRead(
      this.readDeps(),
      undefined,
      'validateCoupon',
      (tx) => couponValidationRows(tx, normalized, tenantId),
    );
    coupon = rows.coupon;
    prefetchedAlreadyRedeemed = rows.alreadyRedeemed;
    if (!coupon) throw new NotFoundException('Coupon code not found');
    if (!coupon.isActive) {
      throw new BadRequestException('This coupon is not active');
    }
    if (!opts?.allowExpired && coupon.expiresAt && coupon.expiresAt <= new Date()) {
      throw new BadRequestException('This coupon has expired');
    }
    if (
      coupon.maxRedemptions !== null &&
      coupon.redeemedCount >= coupon.maxRedemptions
    ) {
      throw new BadRequestException(
        'This coupon has reached its redemption limit',
      );
    }
    if (
      coupon.planIds.length > 0 &&
      (planId == null || !coupon.planIds.includes(planId))
    ) {
      throw new BadRequestException('This coupon does not apply to this plan');
    }
    const already = prefetchedAlreadyRedeemed ? { id: 'redeemed' } : null;
    if (already) {
      throw new ConflictException('This tenant has already redeemed this coupon');
    }
    return coupon;
  }

  /** Discount a coupon gives on a subtotal (never above it). */
  discountFor(
    coupon: { type: string; value: unknown },
    subtotal: number,
  ): number {
    return coupon.type === 'PERCENT'
      ? Math.min(subtotal, round2((subtotal * Number(coupon.value)) / 100))
      : Math.min(Number(coupon.value), subtotal);
  }

  /**
   * Record a redemption inside the caller's transaction (invoice
   * creation / plan change): redemption row + counter increment.
   * The (couponId, tenantId) unique constraint is the backstop
   * against double redemption under concurrency.
   *
   * Packet45-E standalone whole-op (tx=null): billing.money
   * dual-path when identity threaded + flag ON (coupon FOR
   * UPDATE + cap-conditional counter + D1 audit in-tx
   * fail-closed; duplicate/cap refusal rolls back, no audit);
   * flag OFF / no identity = Prisma $transaction + post-commit
   * audit, exact Packet34-D jobs shape. Caller-tx legs (tx
   * non-null, e.g. applyToInvoice/tenants/provisioning) keep
   * the Prisma primitive byte-identical — never split across
   * pools; converted SQL callers compose recordRedemptionRow.
   * Audit discount is exact bignumber HALF_UP 2dp once
   * (moneyText) on both standalone paths — Prisma jobs leg
   * passed the raw number (invalid-input-only divergence).
   */
  async recordRedemption(
    tx: any | null,
    couponId: string,
    tenantId: string,
    invoiceId: string | null,
    standalone?: RecordRedemptionStandaloneOptions,
  ) {
    if (!tx) {
      const discount =
        standalone?.audit?.discount === undefined
          ? undefined
          : Number(moneyText(standalone.audit.discount));
      const money = this.moneyIdentity(standalone?.identity);
      await runBillingMoney(
        this.readDeps(),
        money,
        (r: RecordRedemptionWholeOpResult) => ({
          tenantId,
          action: 'billing.offer.redeemed',
          entity: 'Coupon',
          entityId: couponId,
          after: {
            code: standalone?.audit?.code ?? r.code,
            invoiceId,
            discount,
            invoiceStatus: standalone?.audit?.invoiceStatus,
          },
        }),
        (sqlTx) =>
          recordRedemptionWholeOpRow(sqlTx, {
            couponId,
            tenantId,
            invoiceId,
            now: new Date(),
          }),
      );
      return;
    }
    await tx.couponRedemption.create({
      data: { couponId, tenantId, invoiceId },
    });
    await tx.coupon.update({
      where: { id: couponId },
      data: { redeemedCount: { increment: 1 } },
    });
  }

  /**
   * Redeem an offer against an OPEN invoice: validates the code,
   * applies the discount, records the redemption and settles — all
   * atomically. A coupon that brings the total to zero (100% /
   * fixed >= subtotal) settles the invoice PAID and runs the full
   * paid-invoice effects (subscription extension / reactivation /
   * purchase effect) in the same transaction: no payment proof
   * will ever arrive for a zero-total invoice.
   * `expectedTenantId` scopes the tenant self-service path: a
   * tenant can only redeem against its OWN invoice.
   */
  async applyToInvoice(
    invoiceId: string,
    code: string,
    actorId?: string,
    expectedTenantId?: string,
    actor?: BillingActor,
  ) {
    const normalized = code.trim().toUpperCase();
    // billing.money whole-op (P9-D): validation + discount +
    // redemption claim + settle + paid effects in one tx, D1 audit
    // in-tx. Operator path mints the guard actor; tenant
    // self-service (expectedTenantId from the backend proxy, no
    // operator) mints SYSTEM — expected-tenant scope enforced
    // in-tx either way. Flag OFF = Prisma path byte-identical.
    if (!this.settings) {
      throw new BadRequestException(
        'Settings service is required for this write',
      );
    }
    const settings = this.settings;
    const result = await runBillingMoney(
      this.readDeps(),
      expectedTenantId && !actor
        ? { systemJob: 'billing.offer-tenant-redeem' }
        : { actor },
      (r) => ({
        tenantId: r.tenantId,
        action: 'billing.offer.redeemed',
        entity: 'Coupon',
        entityId: r.coupon.id,
        after: {
          code: normalized,
          invoiceId,
          discount: r.discount,
          invoiceStatus: r.invoiceStatus,
          zeroTotalActivated: r.activated,
          reactivated: r.reactivated,
          discountBefore: r.discountBefore,
          totalBefore: r.totalBefore,
          totalAfter: r.totalAfter,
        },
      }),
      (tx) =>
        applyOfferToInvoiceRow(tx, {
          invoiceId,
          code: normalized,
          expectedTenantId,
          tax: settings.getTax(),
          settings: {
            email: settings.getSaasSmtp(),
            sms: settings.getSaasSms(),
          },
        }),
    );
    return {
      invoice: result.invoice,
      coupon: result.coupon,
      discount: result.discount,
      invoiceStatus: result.invoiceStatus,
      activated: result.activated,
    };
  }
}
