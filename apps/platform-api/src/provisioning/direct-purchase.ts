import { BadRequestException } from '@nestjs/common';
import type { PlatformTx } from '../database';
import { parsePricingDocument } from '../pricing/pricing-document';
import {
  addOnsByKeysRow,
  couponByCodeRow,
  latestPlanVersionRow,
} from './direct-purchase.drizzle';

/**
 * Direct-purchase signup basket resolution + pricing (2026-12-13).
 *
 * The landing builder sends { intent, planSlug, billingMonths,
 * modules: [{ id, quantity }], couponCode }. Nothing monetary is
 * trusted from the client: the plan version and add-on rows are
 * resolved from the console catalogue here, at signup-validation time
 * and again at provisioning time (prices are whatever the console
 * says when the workspace is created).
 *
 * Trial is a normal free package: intent 'trial' resolves the chosen
 * free plan's latest usable version (default slug 'trial') and uses
 * its console-configured features/limits/trialDays exactly. No
 * hardcoded full-product attach — trial add-ons attach only when the
 * console trial settings explicitly list them.
 *
 * Advance billing: 12 months = 1 month free, 24 months = 2 months
 * free, applied to the plan and every recurring module. The paid
 * period itself is ONE plan interval; the remaining prepaid months
 * ride Subscription.freePeriodsRemaining, which the renewal job
 * already rolls forward month by month with no invoice — so metering
 * quotas reset monthly and no renewal invoice double-charges a
 * prepaid month. ONE_TIME modules charge once, never multiplied and
 * never advance-discounted.
 */

export type SignupIntent = 'trial' | 'purchase';

export interface ModuleSelection {
  id: string;
  quantity: number;
}

export interface ResolvedModule {
  addOn: any;
  quantity: number;
}

export interface ResolvedPurchase {
  planVersion: any;
  modules: ResolvedModule[];
  billingMonths: number;
  couponCode: string | null;
}

export const BILLING_MONTHS = [1, 12, 24] as const;
export const MAX_MODULE_QUANTITY = 100;

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Coupon discount on an amount, capped at the amount. Single formula
 * for the signup coupon quote and the provisioning invoice, so the
 * discount shown before signup is the discount invoiced after it.
 * (OffersService.discountFor is the same rule for tenant invoices.)
 */
export function couponDiscountFor(
  coupon: { type: string; value: unknown },
  amount: number,
): number {
  return coupon.type === 'PERCENT'
    ? Math.min(amount, round2((amount * Number(coupon.value)) / 100))
    : Math.min(Number(coupon.value), amount);
}

/** Free months granted by an advance payment (Boss 2026-12-12). */
export function advanceFreeMonths(billingMonths: number): number {
  if (billingMonths === 12) return 1;
  if (billingMonths === 24) return 2;
  return 0;
}

/**
 * Only Unified Inbox (per connected account) and POS (per terminal)
 * are sold in quantity; every other module is exactly 1. Identified
 * by slug/feature keys so a console-created inbox/POS add-on keeps
 * working without a code change.
 */
export function isQuantityModule(addOn: {
  slug?: string;
  features?: unknown;
}): boolean {
  const slug = String(addOn.slug ?? '').toLowerCase();
  if (
    slug === 'admin-unified-inbox' ||
    slug.startsWith('inbox-') ||
    slug === 'pos-system' ||
    slug.startsWith('pos-') ||
    slug === 'pos'
  ) {
    return true;
  }
  const features = Array.isArray(addOn.features) ? addOn.features : [];
  return features.some(
    (key) =>
      typeof key === 'string' &&
      (key === 'admin_unified_inbox' ||
        key.startsWith('inbox_') ||
        key === 'pos_system' ||
        key.startsWith('pos_')),
  );
}

/** Normalise the stored/sent module list; duplicates merge by id. */
export function parseModuleSelections(raw: unknown): ModuleSelection[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new BadRequestException('modules must be an array');
  }
  const byId = new Map<string, number>();
  for (const entry of raw) {
    const id = String((entry as any)?.id ?? '').trim();
    if (!id) throw new BadRequestException('Each module needs an id');
    const quantity = (entry as any)?.quantity ?? 1;
    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_MODULE_QUANTITY
    ) {
      throw new BadRequestException(
        `Module quantity must be between 1 and ${MAX_MODULE_QUANTITY}`,
      );
    }
    byId.set(id, Math.min(MAX_MODULE_QUANTITY, (byId.get(id) ?? 0) + quantity));
  }
  return [...byId.entries()].map(([id, quantity]) => ({ id, quantity }));
}

const VERSION_INCLUDE = {
  plan: {
    select: {
      id: true,
      slug: true,
      name: true,
      isActive: true,
      isPublic: true,
      isFree: true,
    },
  },
} as const;

/**
 * Catalogue reader seam (platform P11): the validation/pricing
 * logic below is shared verbatim between the Prisma reader (flag
 * OFF, byte-identical queries) and the SQL reader
 * (direct-purchase.drizzle.ts, on the caller's PlatformTx under
 * its existing closure — signup.reads public-capture at signup,
 * tenants.provisioning system at provisioning). One logic copy,
 * two row sources; messages/order cannot drift.
 */
interface CatalogueReader {
  latestVersion(planSlug: string): Promise<any | null>;
  addOnsByKeys(ids: string[]): Promise<any[]>;
  couponByCode(code: string): Promise<any | null>;
}

function prismaReader(prisma: any): CatalogueReader {
  return {
    latestVersion: (planSlug) =>
      prisma.planVersion.findFirst({
        where: {
          archivedAt: null,
          effectiveFrom: { lte: new Date() },
          plan: { slug: planSlug, isActive: true },
        },
        orderBy: { version: 'desc' },
        include: VERSION_INCLUDE,
      }),
    addOnsByKeys: (ids) =>
      prisma.addOn.findMany({
        where: {
          isActive: true,
          isPublic: true,
          OR: [{ id: { in: ids } }, { slug: { in: ids } }],
        },
      }),
    couponByCode: (code) =>
      prisma.coupon.findUnique({ where: { code } }),
  };
}

function sqlReader(tx: PlatformTx, now: Date): CatalogueReader {
  return {
    latestVersion: (planSlug) => latestPlanVersionRow(tx, planSlug, now),
    addOnsByKeys: (ids) => addOnsByKeysRow(tx, ids),
    couponByCode: (code) => couponByCodeRow(tx, code),
  };
}

/**
 * Latest usable version of a plan slug: not archived, already
 * effective, highest version number. (The public plans list takes
 * versions[0] unfiltered; provisioning must never land a tenant on an
 * archived or future-dated version.)
 */
export async function resolveLatestPlanVersion(
  prisma: any,
  planSlug: string,
): Promise<any | null> {
  return prismaReader(prisma).latestVersion(planSlug);
}

/** SQL form (P11): same resolution on the caller's PlatformTx. */
export async function resolveLatestPlanVersionSql(
  tx: PlatformTx,
  planSlug: string,
  now = new Date(),
): Promise<any | null> {
  return sqlReader(tx, now).latestVersion(planSlug);
}

/**
 * Trial package resolution: the chosen free package (default the
 * 'trial' plan), latest usable version, features/limits/trialDays
 * exactly as configured in the console. A paid plan cannot be taken
 * as a trial, and there is no fallback to some other default plan —
 * if the trial package is missing/inactive the signup fails loudly
 * so the operator fixes the console config.
 */
export async function resolveTrialPlanVersion(
  prisma: any,
  planSlug?: string | null,
): Promise<any> {
  return resolveTrialPlanVersionWith(prismaReader(prisma), planSlug);
}

/** SQL form (P11): same resolution on the caller's PlatformTx. */
export async function resolveTrialPlanVersionSql(
  tx: PlatformTx,
  planSlug?: string | null,
  now = new Date(),
): Promise<any> {
  return resolveTrialPlanVersionWith(sqlReader(tx, now), planSlug);
}

async function resolveTrialPlanVersionWith(
  reader: CatalogueReader,
  planSlug?: string | null,
): Promise<any> {
  const slug = (planSlug ?? '').trim() || 'trial';
  const version = await reader.latestVersion(slug);
  if (!version) {
    throw new BadRequestException(
      `The trial package "${slug}" is not available. Please contact support.`,
    );
  }
  const price = Number(version.price ?? 0);
  if (!version.plan.isFree && price > 0) {
    throw new BadRequestException(
      `"${version.plan.name}" is a paid package — choose it as a purchase, not a trial.`,
    );
  }
  return version;
}

/**
 * Validate + resolve a purchase basket against the catalogue.
 * Throws BadRequestException with a buyer-readable message; used at
 * signup (fail before the verification email) and at provisioning
 * (the catalogue may have changed in between).
 */
export async function resolvePurchaseSelection(
  prisma: any,
  input: {
    planSlug?: string | null;
    billingMonths?: number | null;
    modules?: unknown;
    couponCode?: string | null;
  },
): Promise<ResolvedPurchase> {
  return resolvePurchaseSelectionWith(prismaReader(prisma), input);
}

/** SQL form (P11): same resolution on the caller's PlatformTx. */
export async function resolvePurchaseSelectionSql(
  tx: PlatformTx,
  input: {
    planSlug?: string | null;
    billingMonths?: number | null;
    modules?: unknown;
    couponCode?: string | null;
  },
  now = new Date(),
): Promise<ResolvedPurchase> {
  return resolvePurchaseSelectionWith(sqlReader(tx, now), input, now);
}

async function resolvePurchaseSelectionWith(
  reader: CatalogueReader,
  input: {
    planSlug?: string | null;
    billingMonths?: number | null;
    modules?: unknown;
    couponCode?: string | null;
  },
  now = new Date(),
): Promise<ResolvedPurchase> {
  const planSlug = (input.planSlug ?? '').trim();
  if (!planSlug) {
    throw new BadRequestException('Choose a plan to purchase');
  }
  const billingMonths = input.billingMonths ?? 1;
  if (!(BILLING_MONTHS as readonly number[]).includes(billingMonths)) {
    throw new BadRequestException('billingMonths must be 1, 12 or 24');
  }
  const selections = parseModuleSelections(input.modules);
  const couponCode = (input.couponCode ?? '').trim().toUpperCase() || null;

  const planVersion = await reader.latestVersion(planSlug);
  if (!planVersion || !planVersion.plan.isPublic) {
    throw new BadRequestException(
      `The plan "${planSlug}" is not available for purchase`,
    );
  }
  if (planVersion.plan.isFree || Number(planVersion.price ?? 0) <= 0) {
    throw new BadRequestException(
      `"${planVersion.plan.name}" is a free package — start it as a trial instead of purchasing it.`,
    );
  }
  if (planVersion.interval === 'ONE_TIME') {
    throw new BadRequestException('This plan cannot be purchased directly');
  }
  const intervalMonths = intervalLengthMonths(
    planVersion.interval,
    planVersion.intervalDays,
  );
  if (billingMonths < intervalMonths) {
    throw new BadRequestException(
      `This plan is billed every ${intervalMonths} months — choose a billing period of at least ${intervalMonths} months`,
    );
  }

  const modules: ResolvedModule[] = [];
  if (selections.length > 0) {
    const ids = selections.map((s) => s.id);
    const addOns = await reader.addOnsByKeys(ids);
    const byKey = new Map<string, any>();
    for (const addOn of addOns) {
      byKey.set(addOn.id, addOn);
      byKey.set(addOn.slug, addOn);
    }
    const seen = new Set<string>();
    for (const selection of selections) {
      const addOn = byKey.get(selection.id);
      if (!addOn) {
        throw new BadRequestException(
          `The module "${selection.id}" is not available for purchase`,
        );
      }
      if (seen.has(addOn.id)) continue;
      seen.add(addOn.id);
      if (selection.quantity > 1 && !isQuantityModule(addOn)) {
        throw new BadRequestException(
          `"${addOn.name}" can only be purchased once (quantity 1)`,
        );
      }
      modules.push({ addOn, quantity: selection.quantity });
    }
  }

  if (couponCode) {
    await assertCouponUsableWith(reader, couponCode, planVersion.plan.id, now);
  }

  return { planVersion, modules, billingMonths, couponCode };
}

/**
 * Coupon pre-validation without a tenant (signup time). The full
 * redemption check (already-redeemed-by-this-tenant) runs in
 * OffersService.validateCoupon at provisioning, inside the invoice
 * transaction path.
 */
export async function assertCouponUsable(
  prisma: any,
  code: string,
  planId: string,
): Promise<any> {
  return assertCouponUsableWith(prismaReader(prisma), code, planId);
}

/** SQL form (P11): same validation on the caller's PlatformTx. */
export async function assertCouponUsableSql(
  tx: PlatformTx,
  code: string,
  planId: string,
  now = new Date(),
): Promise<any> {
  return assertCouponUsableWith(sqlReader(tx, now), code, planId, now);
}

async function assertCouponUsableWith(
  reader: CatalogueReader,
  code: string,
  planId: string,
  now = new Date(),
): Promise<any> {
  const coupon = await reader.couponByCode(code.trim().toUpperCase());
  if (!coupon) throw new BadRequestException('Coupon code not found');
  if (!coupon.isActive) {
    throw new BadRequestException('This coupon is not active');
  }
  if (coupon.expiresAt && coupon.expiresAt <= now) {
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
  if (coupon.planIds.length > 0 && !coupon.planIds.includes(planId)) {
    throw new BadRequestException('This coupon does not apply to this plan');
  }
  return coupon;
}

/** Length of a billing interval in months (CUSTOM via days/30). */
export function intervalLengthMonths(
  interval: string,
  intervalDays?: number | null,
): number {
  if (interval === 'YEARLY') return 12;
  if (interval === 'CUSTOM') {
    return Math.max(1, Math.round((intervalDays ?? 30) / 30));
  }
  return 1;
}

/**
 * Gross + advance-discount amounts for one recurring item.
 * `price` is the catalogue price for its own interval; the monthly
 * equivalent is charged for (billingMonths - freeMonths) months.
 */
export function recurringCharge(input: {
  price: number;
  interval: string;
  intervalDays?: number | null;
  quantity: number;
  billingMonths: number;
}): { gross: number; advanceDiscount: number; net: number } {
  const monthly =
    input.price /
    intervalLengthMonths(input.interval, input.intervalDays);
  const gross = round2(monthly * input.quantity * input.billingMonths);
  const advanceDiscount = round2(
    monthly * input.quantity * advanceFreeMonths(input.billingMonths),
  );
  return { gross, advanceDiscount, net: round2(gross - advanceDiscount) };
}

export interface PurchaseInvoicePlan {
  lines: Array<{ description: string; quantity: number; unitPrice: number }>;
  /** Advance-payment discount (coupon is added by the caller). */
  advanceDiscount: number;
  subtotal: number;
  /** Prepaid months beyond the first paid period. */
  freePeriodsRemaining: number;
}

/**
 * Invoice lines for a direct purchase: gross lines (plan + modules
 * for the full billing period) with the advance discount carried in
 * the invoice discount field alongside any coupon discount, so the
 * buyer sees exactly what the free months saved. A module whose
 * features are all already in the plan is line-priced 0 (the pricing
 * engine's included-in-package rule — never double-charge).
 */
export function buildPurchaseInvoice(resolved: ResolvedPurchase): PurchaseInvoicePlan {
  const { planVersion, modules, billingMonths } = resolved;
  const pricing = parsePricingDocument(planVersion.pricing);
  const planPrice =
    pricing.baseFee?.amount ?? Number(planVersion.price ?? 0);
  const planCharge = recurringCharge({
    price: planPrice,
    interval: planVersion.interval,
    intervalDays: planVersion.intervalDays,
    quantity: 1,
    billingMonths,
  });
  const freeMonths = advanceFreeMonths(billingMonths);
  const periodLabel =
    billingMonths === 1 ? '1 month' : `${billingMonths} months`;
  const lines: PurchaseInvoicePlan['lines'] = [
    {
      description:
        `${planVersion.plan.name} plan — ${periodLabel}` +
        (freeMonths > 0
          ? ` (${freeMonths} month${freeMonths > 1 ? 's' : ''} free with advance payment)`
          : ''),
      quantity: 1,
      unitPrice: planCharge.gross,
    },
  ];
  let advanceDiscount = planCharge.advanceDiscount;

  const planFeatures: string[] = Array.isArray(planVersion.features)
    ? planVersion.features
    : [];
  for (const { addOn, quantity } of modules) {
    const features: string[] = Array.isArray(addOn.features)
      ? addOn.features
      : [];
    const includedInPackage =
      features.length > 0 &&
      features.every((key) => planFeatures.includes(key));
    const qtyLabel = quantity > 1 ? ` x ${quantity}` : '';
    if (includedInPackage) {
      lines.push({
        description: `${addOn.name}${qtyLabel} — included in ${planVersion.plan.name}`,
        quantity: 1,
        unitPrice: 0,
      });
      continue;
    }
    if (addOn.interval === 'ONE_TIME') {
      lines.push({
        description: `${addOn.name}${qtyLabel} — one-time`,
        quantity,
        unitPrice: round2(Number(addOn.price)),
      });
      continue;
    }
    const charge = recurringCharge({
      price: Number(addOn.price),
      interval: addOn.interval,
      intervalDays: addOn.intervalDays,
      quantity,
      billingMonths,
    });
    advanceDiscount = round2(advanceDiscount + charge.advanceDiscount);
    lines.push({
      description: `${addOn.name}${qtyLabel} — ${periodLabel}`,
      quantity: 1,
      unitPrice: charge.gross,
    });
  }

  const subtotal = round2(
    lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0),
  );
  const intervalMonths = intervalLengthMonths(
    planVersion.interval,
    planVersion.intervalDays,
  );
  const periodsCovered = Math.max(
    1,
    Math.round(billingMonths / intervalMonths),
  );
  return {
    lines,
    advanceDiscount,
    subtotal,
    // First period is the paid period the invoice activates; the rest
    // of the prepaid months roll free at renewal, plus any free
    // months the plan version itself grants (pricing.freeMonths).
    freePeriodsRemaining:
      periodsCovered - 1 + (pricing.freeMonths ?? 0),
  };
}
