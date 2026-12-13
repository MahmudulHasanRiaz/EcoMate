import {
  advanceFreeMonths,
  couponDiscountFor,
  buildPurchaseInvoice,
  isQuantityModule,
  parseModuleSelections,
  recurringCharge,
  resolvePurchaseSelection,
  resolveTrialPlanVersion,
} from './direct-purchase';

const paidVersion = {
  id: 'pv-growth',
  price: 2499,
  interval: 'MONTHLY',
  intervalDays: null,
  trialDays: 14,
  features: ['core_admin', 'storefront'],
  limits: { products: 1000 },
  pricing: {},
  plan: {
    id: 'plan-growth',
    slug: 'growth',
    name: 'Growth',
    isActive: true,
    isPublic: true,
    isFree: false,
  },
};

const inbox = {
  id: 'addon-inbox',
  slug: 'admin-unified-inbox',
  name: 'Unified Inbox',
  price: 499,
  interval: 'MONTHLY',
  intervalDays: null,
  features: ['admin_unified_inbox'],
  limits: {},
  isActive: true,
  isPublic: true,
};

const storefront = {
  id: 'addon-storefront',
  slug: 'storefront',
  name: 'Storefront',
  price: 499,
  interval: 'MONTHLY',
  intervalDays: null,
  features: ['storefront'],
  limits: {},
  isActive: true,
  isPublic: true,
};

function prismaWith(version: any = paidVersion, addOns: any[] = [inbox, storefront]) {
  return {
    planVersion: { findFirst: jest.fn().mockResolvedValue(version) },
    addOn: { findMany: jest.fn().mockResolvedValue(addOns) },
    coupon: { findUnique: jest.fn().mockResolvedValue(null) },
  } as any;
}

describe('direct-purchase pricing', () => {
  it('coupon discount: percent/fixed, capped at the amount', () => {
    expect(couponDiscountFor({ type: 'PERCENT', value: 10 }, 1000)).toBe(100);
    expect(couponDiscountFor({ type: 'PERCENT', value: 100 }, 1000)).toBe(1000);
    expect(couponDiscountFor({ type: 'FIXED', value: 250 }, 1000)).toBe(250);
    expect(couponDiscountFor({ type: 'FIXED', value: 5000 }, 1000)).toBe(1000);
  });

  it('advance discount: 12 months 1 free, 24 months 2 free, 1 month none', () => {
    expect(advanceFreeMonths(1)).toBe(0);
    expect(advanceFreeMonths(12)).toBe(1);
    expect(advanceFreeMonths(24)).toBe(2);
    expect(
      recurringCharge({
        price: 1000,
        interval: 'MONTHLY',
        quantity: 1,
        billingMonths: 12,
      }),
    ).toEqual({ gross: 12000, advanceDiscount: 1000, net: 11000 });
    expect(
      recurringCharge({
        price: 1000,
        interval: 'MONTHLY',
        quantity: 2,
        billingMonths: 24,
      }),
    ).toEqual({ gross: 48000, advanceDiscount: 4000, net: 44000 });
  });

  it('yearly-priced items charge the monthly equivalent', () => {
    expect(
      recurringCharge({
        price: 12000,
        interval: 'YEARLY',
        quantity: 1,
        billingMonths: 12,
      }),
    ).toEqual({ gross: 12000, advanceDiscount: 1000, net: 11000 });
  });

  it('builds gross lines, advance discount and prepaid free periods', () => {
    const invoice = buildPurchaseInvoice({
      planVersion: paidVersion,
      modules: [
        { addOn: inbox, quantity: 2 },
        { addOn: storefront, quantity: 1 },
      ],
      billingMonths: 12,
      couponCode: null,
    });
    // Plan 2499x12 + Inbox 499x2x12; Storefront already in the plan.
    expect(invoice.subtotal).toBe(2499 * 12 + 499 * 2 * 12);
    expect(invoice.advanceDiscount).toBe(2499 + 499 * 2);
    expect(invoice.freePeriodsRemaining).toBe(11);
    expect(invoice.lines[2].unitPrice).toBe(0);
    expect(invoice.lines[2].description).toContain('included in Growth');
  });

  it('one-time modules charge once, never multiplied or discounted', () => {
    const invoice = buildPurchaseInvoice({
      planVersion: paidVersion,
      modules: [
        {
          addOn: { ...inbox, interval: 'ONE_TIME', price: 5000 },
          quantity: 3,
        },
      ],
      billingMonths: 24,
      couponCode: null,
    });
    const line = invoice.lines[1];
    expect(line.quantity).toBe(3);
    expect(line.unitPrice).toBe(5000);
    expect(invoice.advanceDiscount).toBe(2499 * 2);
    expect(invoice.freePeriodsRemaining).toBe(23);
  });
});

describe('module selections', () => {
  it('merges duplicates and defaults quantity to 1', () => {
    expect(
      parseModuleSelections([{ id: 'a' }, { id: 'a', quantity: 2 }]),
    ).toEqual([{ id: 'a', quantity: 3 }]);
  });

  it('rejects out-of-range quantities', () => {
    expect(() => parseModuleSelections([{ id: 'a', quantity: 0 }])).toThrow(
      'quantity',
    );
    expect(() => parseModuleSelections([{ id: 'a', quantity: 101 }])).toThrow(
      'quantity',
    );
  });

  it('only Inbox/POS modules are quantity modules', () => {
    expect(isQuantityModule(inbox)).toBe(true);
    expect(
      isQuantityModule({ slug: 'pos-system', features: ['pos_system'] }),
    ).toBe(true);
    expect(isQuantityModule(storefront)).toBe(false);
  });
});

describe('resolvePurchaseSelection', () => {
  it('resolves plan + modules by id or slug', async () => {
    const resolved = await resolvePurchaseSelection(prismaWith(), {
      planSlug: 'growth',
      billingMonths: 12,
      modules: [
        { id: 'addon-inbox', quantity: 2 },
        { id: 'storefront', quantity: 1 },
      ],
    });
    expect(resolved.planVersion.id).toBe('pv-growth');
    expect(resolved.modules.map((m) => m.quantity)).toEqual([2, 1]);
  });

  it('rejects quantity > 1 for a non-quantity module', async () => {
    await expect(
      resolvePurchaseSelection(prismaWith(), {
        planSlug: 'growth',
        billingMonths: 1,
        modules: [{ id: 'storefront', quantity: 2 }],
      }),
    ).rejects.toThrow('quantity 1');
  });

  it('rejects a free package as a purchase', async () => {
    const free = {
      ...paidVersion,
      price: 0,
      plan: { ...paidVersion.plan, slug: 'trial', name: 'Trial', isFree: true },
    };
    await expect(
      resolvePurchaseSelection(prismaWith(free), {
        planSlug: 'trial',
        billingMonths: 1,
        modules: [],
      }),
    ).rejects.toThrow('free package');
  });

  it('rejects an unknown module and a bad billing period', async () => {
    await expect(
      resolvePurchaseSelection(prismaWith(), {
        planSlug: 'growth',
        billingMonths: 1,
        modules: [{ id: 'nope', quantity: 1 }],
      }),
    ).rejects.toThrow('not available');
    await expect(
      resolvePurchaseSelection(prismaWith(), {
        planSlug: 'growth',
        billingMonths: 6,
        modules: [],
      }),
    ).rejects.toThrow('1, 12 or 24');
  });

  it('validates the coupon against the chosen plan', async () => {
    const prisma = prismaWith();
    prisma.coupon.findUnique.mockResolvedValue({
      id: 'c1',
      code: 'SAVE10',
      isActive: true,
      expiresAt: null,
      maxRedemptions: null,
      redeemedCount: 0,
      planIds: ['some-other-plan'],
    });
    await expect(
      resolvePurchaseSelection(prisma, {
        planSlug: 'growth',
        billingMonths: 1,
        modules: [],
        couponCode: 'save10',
      }),
    ).rejects.toThrow('does not apply to this plan');
  });
});

describe('resolveTrialPlanVersion', () => {
  it('resolves the trial package latest version from console config', async () => {
    const trial = {
      ...paidVersion,
      price: 0,
      features: ['core_admin'],
      limits: { products: 50 },
      trialDays: 7,
      plan: {
        id: 'plan-trial',
        slug: 'trial',
        name: 'Trial',
        isActive: true,
        isPublic: false,
        isFree: true,
      },
    };
    const prisma = prismaWith(trial);
    const version = await resolveTrialPlanVersion(prisma);
    expect(version.features).toEqual(['core_admin']);
    expect(version.limits).toEqual({ products: 50 });
    expect(version.trialDays).toBe(7);
    expect(prisma.planVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          archivedAt: null,
          plan: { slug: 'trial', isActive: true },
        }),
        orderBy: { version: 'desc' },
      }),
    );
  });

  it('rejects a paid plan taken as a trial and a missing trial package', async () => {
    await expect(
      resolveTrialPlanVersion(prismaWith(), 'growth'),
    ).rejects.toThrow('paid package');
    await expect(
      resolveTrialPlanVersion(prismaWith(null)),
    ).rejects.toThrow('trial package "trial" is not available');
  });
});
