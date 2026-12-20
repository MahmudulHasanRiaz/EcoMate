import { evaluateDiscounts } from '../discount-evaluation';
import {
  evaluateDiscountsExact,
  exactSubtotal,
  isOnSalePriceExact,
  type ExactDiscountLine,
  type ExactDiscountRule,
} from '../discount-evaluation-exact';

/**
 * Packet26-A exact-money engine: bignumber, string amounts,
 * rounding-once HALF_UP 2dp per line, lines/byDiscount/total
 * reconciling. PINNED divergence vs Prisma float engine:
 * 50% of 4.27 -> exact 2.14, float round2 2.13.
 */
const NOW = new Date('2026-12-01T10:00:00.000Z');
const rule = (over: Partial<ExactDiscountRule> = {}): ExactDiscountRule => ({
  id: 'd1', title: 'Campaign', scope: 'SITEWIDE', categoryIds: [],
  productIds: [], variantIds: [], type: 'percentage', value: '50.00',
  minOrderAmount: null, minQuantity: null, excludeSaleItems: false,
  maxDiscountAmount: null, combineWithCoupon: true, maxUses: null,
  maxUsesPerCustomer: null, firstOrderOnly: false, priority: 0,
  startsAt: null, endsAt: null, isActive: true, ...over,
});
const line = (over: Partial<ExactDiscountLine> = {}): ExactDiscountLine => ({
  productId: 'p1', categoryIds: [], quantity: 1, unitPrice: '4.27', ...over,
});

describe('packet26-A exact discount engine', () => {
  it('pinned divergence: 50% of 4.27 -> 2.14 exact vs 2.13 float', () => {
    const exact = evaluateDiscountsExact([rule()], [line()], [], NOW);
    expect(exact.totalDiscount).toBe('2.14');
    expect(exact.lines).toEqual([
      { productId: 'p1', discountId: 'd1', discountTitle: 'Campaign', amount: '2.14' },
    ]);
    expect(exact.byDiscount).toEqual([
      { discountId: 'd1', discountTitle: 'Campaign', amount: '2.14' },
    ]);
    const float = evaluateDiscounts(
      [{ ...rule(), value: 50, minOrderAmount: null, maxDiscountAmount: null }],
      [{ productId: 'p1', categoryIds: [], quantity: 1, unitPrice: 4.27 }],
      [], NOW,
    );
    expect(float.totalDiscount).toBe(2.13);
  });

  it('rounding-once: unrounded lines, byDiscount/total = sum of rounded lines', () => {
    // 10% of 0.15 = 0.015 -> 0.02 per line; three lines reconcile.
    const res = evaluateDiscountsExact(
      [rule({ value: '10.00' })],
      [line({ unitPrice: '0.15' }), line({ productId: 'p2', unitPrice: '0.15' }),
       line({ productId: 'p3', unitPrice: '0.15' })],
      [], NOW,
    );
    expect(res.lines.map((l) => l.amount)).toEqual(['0.02', '0.02', '0.02']);
    expect(res.byDiscount[0].amount).toBe('0.06');
    expect(res.totalDiscount).toBe('0.06');
    expect(exactSubtotal([line({ unitPrice: '0.15', quantity: 3 })])).toBe('0.45');
  });

  it('cap: unrounded aggregate over cap scales, drift folds, total == cap', () => {
    // 50% of 10.01 x3 = 5.005 each, agg 15.015 > cap 10.00.
    // factor 10/15.015; scaled 3.333... -> 3.33 x3 = 9.99, drift
    // +0.01 into largest (first) line.
    const res = evaluateDiscountsExact(
      [rule({ maxDiscountAmount: '10.00' })],
      [line({ unitPrice: '10.01' }), line({ productId: 'p2', unitPrice: '10.01' }),
       line({ productId: 'p3', unitPrice: '10.01' })],
      [], NOW,
    );
    expect(res.lines.map((l) => l.amount)).toEqual(['3.34', '3.33', '3.33']);
    expect(res.byDiscount[0].amount).toBe('10.00');
    expect(res.totalDiscount).toBe('10.00');
  });

  it('cap at/below zero zeroes the rule; cap above aggregate untouched', () => {
    expect(evaluateDiscountsExact(
      [rule({ maxDiscountAmount: '0.00' })], [line()], [], NOW,
    ).totalDiscount).toBe('0.00');
    expect(evaluateDiscountsExact(
      [rule({ maxDiscountAmount: '99.00' })], [line()], [], NOW,
    ).totalDiscount).toBe('2.14');
  });

  it('flat per-unit clamped to line total; >100% clamped; addon in base', () => {
    const flat = evaluateDiscountsExact(
      [rule({ type: 'flat', value: '100.00' })],
      [line({ unitPrice: '60.00', quantity: 2 })], [], NOW,
    );
    expect(flat.totalDiscount).toBe('120.00');
    const over = evaluateDiscountsExact(
      [rule({ value: '150.00' })], [line({ unitPrice: '10.00' })], [], NOW,
    );
    expect(over.totalDiscount).toBe('10.00');
    const addon = evaluateDiscountsExact(
      [rule({ value: '10.00' })],
      [line({ unitPrice: '100.00', addonAmount: '20.00' })], [], NOW,
    );
    expect(addon.totalDiscount).toBe('12.00');
  });

  it('exact threshold: scoped subtotal 0.10+0.20 meets min 0.30; below skips', () => {
    const lines = [line({ unitPrice: '0.10' }), line({ productId: 'p2', unitPrice: '0.20' })];
    const met = evaluateDiscountsExact(
      [rule({ value: '10.00', minOrderAmount: '0.30' })], lines, [], NOW,
    );
    expect(met.skipped).toEqual([]);
    const below = evaluateDiscountsExact(
      [rule({ value: '10.00', minOrderAmount: '0.31' })], lines, [], NOW,
    );
    expect(below.skipped).toEqual([
      { discountId: 'd1', discountTitle: 'Campaign', reason: 'below-minimum' },
    ]);
    expect(below.totalDiscount).toBe('0.00');
  });

  it('winner: priority first, unrounded amount breaks ties, sub-poisha never wins', () => {
    const res = evaluateDiscountsExact(
      [rule({ id: 'low', value: '90.00', priority: 1 }),
       rule({ id: 'high', value: '10.00', priority: 2 })],
      [line({ unitPrice: '100.00' })], [], NOW,
    );
    expect(res.lines[0].discountId).toBe('high');
    // 0.4% of 1.00 = 0.004 rounds to 0.00 -> no line (float parity).
    const tiny = evaluateDiscountsExact(
      [rule({ value: '0.40' })], [line({ unitPrice: '1.00' })], [], NOW,
    );
    expect(tiny.lines).toEqual([]);
    expect(tiny.totalDiscount).toBe('0.00');
  });

  it('category subtree + variant narrowing + sale exclusion + coupon gate', () => {
    const cats = [
      { id: 'root', parentId: null }, { id: 'child', parentId: 'root' },
    ];
    const cat = evaluateDiscountsExact(
      [rule({ scope: 'CATEGORY', categoryIds: ['root'], value: '10.00' })],
      [line({ unitPrice: '100.00', categoryIds: ['child'] })], cats, NOW,
    );
    expect(cat.totalDiscount).toBe('10.00');
    const variant = evaluateDiscountsExact(
      [rule({ scope: 'PRODUCT', productIds: ['p1'], variantIds: ['v1'], value: '10.00' })],
      [line({ unitPrice: '100.00', variantId: 'v2' })], [], NOW,
    );
    expect(variant.totalDiscount).toBe('0.00');
    const sale = evaluateDiscountsExact(
      [rule({ excludeSaleItems: true, value: '10.00' })],
      [line({ unitPrice: '100.00', isOnSale: true })], [], NOW,
    );
    expect(sale.totalDiscount).toBe('0.00');
    const coupon = evaluateDiscountsExact(
      [rule({ combineWithCoupon: false })], [line()], [], NOW,
      { couponPresent: true },
    );
    expect(coupon.skipped).toEqual([
      { discountId: 'd1', discountTitle: 'Campaign', reason: 'coupon-present' },
    ]);
  });

  it('isOnSalePriceExact mirrors float semantics on strings', () => {
    expect(isOnSalePriceExact(
      { salePrice: '400.00', price: '500.00' },
      { salePrice: null, basePrice: '500.00' },
    )).toBe(true);
    expect(isOnSalePriceExact(
      { salePrice: null, price: '500.00' },
      { salePrice: '400.00', basePrice: '500.00' },
    )).toBe(false);
    expect(isOnSalePriceExact(
      null, { salePrice: '4.27', basePrice: '4.28' },
    )).toBe(true);
    expect(isOnSalePriceExact(
      null, { salePrice: '4.28', basePrice: '4.28' },
    )).toBe(false);
  });
});
