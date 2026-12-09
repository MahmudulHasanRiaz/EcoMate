import {
  __setProductPnlNativeForTests,
  createProductPnlEngine,
  productPnlInputToNativeJson,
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
