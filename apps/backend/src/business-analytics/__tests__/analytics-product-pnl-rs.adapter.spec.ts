import {
  __setProductPnlNativeForTests,
  compareProductPnlParity,
  createProductPnlEngine,
  decimalAbsDiff,
  productPnlInputToNativeJson,
  PRODUCT_PNL_PARITY_FLAG,
  PRODUCT_PNL_RUST_FLAG,
} from '../analytics-product-pnl-rs.adapter';
import type { ProductPnlInput, ProductPnlResult } from '../analytics-products.service';

const input = {
  range: { start: new Date('2026-09-01T00:00:00Z'), end: new Date('2026-09-30T00:00:00Z') },
  orders: [],
} as unknown as ProductPnlInput;

const jsResult = {
  variants: [],
  uncostedLines: [],
  totals: { gross: 1 },
} as unknown as ProductPnlResult;

describe('analytics-product-pnl-rs adapter (dark gate)', () => {
  const prev = process.env[PRODUCT_PNL_RUST_FLAG];
  afterEach(() => {
    if (prev === undefined) delete process.env[PRODUCT_PNL_RUST_FLAG];
    else process.env[PRODUCT_PNL_RUST_FLAG] = prev;
    __setProductPnlNativeForTests(undefined);
  });

  it('flag off → JS fallback even when native exists', async () => {
    delete process.env[PRODUCT_PNL_RUST_FLAG];
    __setProductPnlNativeForTests({
      computeProductPnlAsync: async () => '{"variants":[],"uncostedLines":[],"totals":{"gross":"9"}}',
    });
    const engine = createProductPnlEngine(() => jsResult);
    await expect(engine.computeProductPnl(input)).resolves.toBe(jsResult);
    expect(engine.lastEngine()).toBe('js-fallback');
  });

  it('flag on + native → rust result, money strings become numbers', async () => {
    process.env[PRODUCT_PNL_RUST_FLAG] = '1';
    __setProductPnlNativeForTests({
      computeProductPnlAsync: async () =>
        '{"variants":[],"uncostedLines":[],"totals":{"gross":"900.00","net":"900"}}',
    });
    const engine = createProductPnlEngine(() => jsResult);
    const out = await engine.computeProductPnl(input);
    expect(out.totals.gross).toBe(900);
    expect(engine.lastEngine()).toBe('rust-native');
  });

  it('flag on + native throws → JS fallback, never fails request', async () => {
    process.env[PRODUCT_PNL_RUST_FLAG] = '1';
    __setProductPnlNativeForTests({
      computeProductPnlAsync: async () => {
        throw new Error('native boom');
      },
    });
    const engine = createProductPnlEngine(() => jsResult);
    await expect(engine.computeProductPnl(input)).resolves.toBe(jsResult);
  });

  it('wire JSON: money as strings, non-finite → "0"', () => {
    const wire = JSON.parse(
      productPnlInputToNativeJson({
        ...input,
        orders: [
          {
            id: 'o1',
            subtotal: Number.NaN,
            discount: 100,
            discountType: 'flat',
            status: 'Delivered',
            timeline: [],
            items: [],
            payments: [],
          },
        ],
      } as unknown as ProductPnlInput),
    );
    expect(wire.orders[0].subtotal).toBe('0');
    expect(wire.orders[0].discount).toBe('100');
    expect(wire.range).toEqual(['2026-09-01T00:00:00.000Z', '2026-09-30T00:00:00.000Z']);
  });
});

// --- Shadow parity + exact-decimal comparison ------------------------------
// Fixtures are ProductPnlResult shapes (the adapter spec stays runtime-
// pure: no Nest/Prisma import). The Bangla/manual case mirrors what both
// engines produce for a delivered order whose manual (productId=null)
// line is ignored and whose Bangla-named product carries a discount and
// a cross-period return.

function fullResult(
  overrides: Partial<ProductPnlResult['totals']> = {},
): ProductPnlResult {
  const variant = {
    productId: 'পাঞ্জাবি-১',
    variantId: null,
    gross: 1000,
    discount: 100,
    returns: 200,
    cogs: 420,
    returnedCogs: 84,
    units: 5,
    returnedUnits: 1,
    marketing: 30,
    fulfillment: 49,
    fees: 12.5,
    uncostedUnits: 0,
    uncostedLines: 0,
    missingShippingCost: false,
    missingFee: false,
    recognisedOrders: ['order-bangla-1'],
    returnOrders: ['order-bangla-1'],
  };
  return {
    variants: [variant],
    uncostedLines: [],
    totals: {
      gross: 1000,
      discount: 100,
      returns: 200,
      net: 700,
      cogs: 420,
      returnedCogs: 84,
      units: 5,
      marketing: 30,
      fulfillment: 49,
      fees: 12.5,
      contribution: 272.5,
      uncostedUnits: 0,
      uncostedLines: 0,
      ...overrides,
    },
  } as unknown as ProductPnlResult;
}

function nativeJsonOf(result: ProductPnlResult): string {
  // Mirror the Rust wire shape: money as strings.
  return JSON.stringify(result, (_k, v) =>
    typeof v === 'number' ? String(v) : v,
  );
}

describe('product P&L shadow parity', () => {
  const prevRust = process.env[PRODUCT_PNL_RUST_FLAG];
  const prevParity = process.env[PRODUCT_PNL_PARITY_FLAG];
  afterEach(() => {
    for (const [flag, prev] of [
      [PRODUCT_PNL_RUST_FLAG, prevRust],
      [PRODUCT_PNL_PARITY_FLAG, prevParity],
    ] as const) {
      if (prev === undefined) delete process.env[flag];
      else process.env[flag] = prev;
    }
    __setProductPnlNativeForTests(undefined);
  });

  it('decimalAbsDiff is exact where float subtraction is not', () => {
    expect(decimalAbsDiff(0.3, 0.1)).toBe('0.2');
    expect(decimalAbsDiff('710.015', 710.005)).toBe('0.01');
    expect(decimalAbsDiff(1e-7, 0)).toBe('0.0000001');
    expect(decimalAbsDiff(-5.5, 5.5)).toBe('11');
    expect(decimalAbsDiff(0, '0.00')).toBe('0');
    expect(decimalAbsDiff(Number.NaN, 1)).toBeNull();
  });

  it('identical Bangla/discount/return fixture (manual line excluded by both) is exact', () => {
    const summary = compareProductPnlParity(fullResult(), fullResult());
    expect(summary.status).toBe('exact');
    expect(summary.maxAbsDiff).toBe('0');
    expect(summary.mismatchedFields).toEqual([]);
  });

  it('zero fixture is exact', () => {
    const zero = {
      variants: [],
      uncostedLines: [],
      totals: Object.fromEntries(
        Object.keys(fullResult().totals).map((k) => [k, 0]),
      ),
    } as unknown as ProductPnlResult;
    expect(compareProductPnlParity(zero, zero).status).toBe('exact');
  });

  it('one-paisa f64-vs-Decimal diff is within-tolerance, more is mismatch', () => {
    const within = compareProductPnlParity(
      fullResult(),
      fullResult({ contribution: 272.51 }),
    );
    expect(within.status).toBe('within-tolerance');
    expect(within.maxAbsDiff).toBe('0.01');

    const beyond = compareProductPnlParity(
      fullResult(),
      fullResult({ returns: 200.02 }),
    );
    expect(beyond.status).toBe('mismatch');
    expect(beyond.mismatchedFields).toContain('totals.returns');
  });

  it('structural diffs (missing variant, incidence set) are never tolerated', () => {
    const missing = fullResult();
    missing.variants = [];
    const s1 = compareProductPnlParity(fullResult(), missing);
    expect(s1.status).toBe('mismatch');
    expect(s1.mismatchedFields).toContain('variants.count');

    const incidence = fullResult();
    incidence.variants[0].returnOrders = [];
    const s2 = compareProductPnlParity(fullResult(), incidence);
    expect(s2.status).toBe('mismatch');
    expect(s2.mismatchedFields).toContain('variants.returnOrders');
  });

  it('parity mode serves JS even with Rust flag on, logs summary without tenant data', async () => {
    process.env[PRODUCT_PNL_RUST_FLAG] = '1';
    process.env[PRODUCT_PNL_PARITY_FLAG] = '1';
    const js = fullResult();
    __setProductPnlNativeForTests({
      computeProductPnlAsync: async () =>
        nativeJsonOf(fullResult({ contribution: 999 })),
    });
    const lines: string[] = [];
    const engine = createProductPnlEngine(() => js, {
      log: (l) => lines.push(l),
    });
    await expect(engine.computeProductPnl(input)).resolves.toBe(js);
    expect(engine.lastEngine()).toBe('js-shadow-parity');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('status=mismatch');
    expect(lines[0]).toContain('totals.contribution');
    expect(lines[0]).not.toContain('পাঞ্জাবি');
    expect(lines[0]).not.toContain('order-bangla-1');
    expect(lines[0]).not.toContain('999');
  });

  it('parity mode with native absent/error still serves JS', async () => {
    process.env[PRODUCT_PNL_PARITY_FLAG] = '1';
    const js = fullResult();
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);

    __setProductPnlNativeForTests(null);
    await expect(
      createProductPnlEngine(() => js, { log }).computeProductPnl(input),
    ).resolves.toBe(js);
    expect(lines[0]).toContain('status=native-absent');

    __setProductPnlNativeForTests({
      computeProductPnlAsync: async () => {
        throw new Error('boom with tenant fragment পাঞ্জাবি');
      },
    });
    await expect(
      createProductPnlEngine(() => js, { log }).computeProductPnl(input),
    ).resolves.toBe(js);
    expect(lines[1]).toContain('status=native-error');
    expect(lines[1]).not.toContain('পাঞ্জাবি');
  });
});
