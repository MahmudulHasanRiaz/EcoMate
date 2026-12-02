import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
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

@Injectable()
export class OffersService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
  ) {}

  async listOffers(activeOnly = false) {
    return this.prisma.coupon.findMany({
      where: activeOnly ? { isActive: true } : {},
      orderBy: { createdAt: 'desc' },
    });
  }

  async createOffer(input: CreateOfferInput, actorId?: string) {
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
    const existing = await this.prisma.coupon.findUnique({
      where: { code },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('An offer with this code already exists');
    }
    const duration =
      input.kind === 'free_months'
        ? 'MONTHS'
        : input.durationMonths
          ? 'MONTHS'
          : 'ONCE';
    const coupon = await this.prisma.coupon.create({
      data: {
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
    });
    await this.audit.record({
      actorId,
      action: 'billing.offer.create',
      entity: 'Coupon',
      entityId: coupon.id,
      after: { code, kind: input.kind, type: input.type, value: input.value },
    });
    return coupon;
  }

  /**
   * Redeem an offer against an OPEN invoice: validates the code (active,
   * unexpired, under the redemption cap, plan-scoped, not already
   * redeemed by this tenant), applies the discount, and records the
   * redemption — atomically, so a discount is never applied without
   * its redemption row.
   */
  async applyToInvoice(invoiceId: string, code: string, actorId?: string) {
    const normalized = code.trim().toUpperCase();
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        subscription: {
          select: { planVersion: { select: { planId: true } } },
        },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.status !== 'OPEN') {
      throw new BadRequestException('Offers apply only to OPEN invoices');
    }
    const coupon = await this.prisma.coupon.findUnique({
      where: { code: normalized },
    });
    if (!coupon) throw new NotFoundException('Offer code not found');
    if (!coupon.isActive) {
      throw new BadRequestException('This offer is not active');
    }
    if (coupon.expiresAt && coupon.expiresAt <= new Date()) {
      throw new BadRequestException('This offer has expired');
    }
    if (
      coupon.maxRedemptions !== null &&
      coupon.redeemedCount >= coupon.maxRedemptions
    ) {
      throw new BadRequestException('This offer has reached its redemption limit');
    }
    const planId = invoice.subscription?.planVersion?.planId ?? null;
    if (
      coupon.planIds.length > 0 &&
      (planId === null || !coupon.planIds.includes(planId))
    ) {
      throw new BadRequestException('This offer does not apply to this plan');
    }
    const already = await this.prisma.couponRedemption.findUnique({
      where: {
        couponId_tenantId: { couponId: coupon.id, tenantId: invoice.tenantId },
      },
      select: { id: true },
    });
    if (already) {
      throw new ConflictException('This tenant has already redeemed this offer');
    }
    const subtotal = Number(invoice.subtotal);
    const discount =
      coupon.type === 'PERCENT'
        ? round2((subtotal * Number(coupon.value)) / 100)
        : Math.min(Number(coupon.value), subtotal);
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await this.invoices.applyDiscount(
        invoiceId,
        discount,
        actorId,
        tx as never,
      );
      await tx.couponRedemption.create({
        data: {
          couponId: coupon.id,
          tenantId: invoice.tenantId,
          invoiceId,
        },
      });
      await tx.coupon.update({
        where: { id: coupon.id },
        data: { redeemedCount: { increment: 1 } },
      });
      return result;
    });
    await this.audit.record({
      actorId,
      tenantId: invoice.tenantId,
      action: 'billing.offer.redeemed',
      entity: 'Coupon',
      entityId: coupon.id,
      after: { code: normalized, invoiceId, discount },
    });
    return { invoice: updated, coupon, discount };
  }
}
