/**
 * Rust product-P&L adapter — DARK (slice D, 2026-12-10).
 *
 * Gate: `ANALYTICS_PRODUCT_PNL_RUST=1` AND a native binding exporting
 * `computeProductPnlAsync` must both be present; otherwise the injected
 * JS `computeProductPnl` runs exactly as today. Any native failure falls
 * back to JS (correct product P&L beats a failed request), mirroring
 * `analytics-compute-rs.adapter.ts` (P&L ladder). Money crosses as
 * strings; non-finite JS numbers map to "0" (allocateDiscount clamp).
 * Decimal-exact Rust totals may differ from JS f64 in the last paisa —
 * see `apps/analytics-compute/src/product_pnl.rs` deviation note; flip
 * the flag only after a shadow parity run at 0.01 tolerance.
 */
import type {
  ProductPnlInput,
  ProductPnlResult,
} from './analytics-products.service';

export const PRODUCT_PNL_RUST_FLAG = 'ANALYTICS_PRODUCT_PNL_RUST';

export interface ProductPnlNative {
  computeProductPnlAsync(input: string): Promise<string>;
}

type JsCompute = (input: ProductPnlInput) => ProductPnlResult;

function moneyString(n: number): string {
  return Number.isFinite(n) ? String(n) : '0';
}

export function productPnlInputToNativeJson(input: ProductPnlInput): string {
  return JSON.stringify({
    range: [input.range.start.toISOString(), input.range.end.toISOString()],
    scope: input.scope ?? null,
    orders: input.orders.map((o) => ({
      id: o.id,
      subtotal: moneyString(o.subtotal),
      discount: moneyString(o.discount),
      discountType: o.discountType,
      status: o.status,
      timeline: (o.timeline ?? []).map((e) => ({
        status: e.status,
        timestamp:
          e.timestamp instanceof Date
            ? Number.isNaN(e.timestamp.getTime())
              ? null
              : e.timestamp.toISOString()
            : e.timestamp ?? null,
      })),
      dispatchDeliveredAt: o.dispatchDeliveredAt?.toISOString() ?? null,
      shippingCost:
        o.shippingCost === null || o.shippingCost === undefined
          ? null
          : moneyString(o.shippingCost),
      items: o.items.map((i) => ({
        orderItemId: i.orderItemId,
        productId: i.productId ?? null,
        variantId: i.variantId ?? null,
        price: moneyString(i.price),
        quantity: moneyString(i.quantity),
        costSnapshot:
          i.costSnapshot === null || i.costSnapshot === undefined
            ? null
            : moneyString(i.costSnapshot),
        addonAmount:
          i.addonAmount === null || i.addonAmount === undefined
            ? null
            : moneyString(i.addonAmount),
        addonCostAmount:
          i.addonCostAmount === null || i.addonCostAmount === undefined
            ? null
            : moneyString(i.addonCostAmount),
        sourceWarehouseId: i.sourceWarehouseId ?? null,
        categoryIds: i.categoryIds ?? [],
        comboComponents: (i.comboComponents ?? []).map((c) => ({
          productId: c.productId,
          variantId: c.variantId ?? null,
          totalQuantity: moneyString(c.totalQuantity),
          categoryIds: c.categoryIds ?? [],
        })),
        marketingCost: moneyString(i.marketingCost ?? 0),
      })),
      payments: (o.payments ?? []).map((p) => ({
        amount: moneyString(p.amount),
        status: p.status,
        feeAmount:
          p.feeAmount === null || p.feeAmount === undefined
            ? null
            : moneyString(p.feeAmount),
      })),
    })),
  });
}

/** Native result money strings → the JS number shape callers consume. */
export function productPnlResultFromNativeJson(json: string): ProductPnlResult {
  const raw = JSON.parse(json);
  const num = (v: unknown) => Number(v ?? 0);
  return {
    variants: (raw.variants ?? []).map((v: any) => ({
      ...v,
      gross: num(v.gross),
      discount: num(v.discount),
      returns: num(v.returns),
      cogs: num(v.cogs),
      returnedCogs: num(v.returnedCogs),
      units: num(v.units),
      returnedUnits: num(v.returnedUnits),
      marketing: num(v.marketing),
      fulfillment: num(v.fulfillment),
      fees: num(v.fees),
      uncostedUnits: num(v.uncostedUnits),
    })),
    uncostedLines: (raw.uncostedLines ?? []).map((l: any) => ({
      ...l,
      quantity: num(l.quantity),
      lineNet: num(l.lineNet),
    })),
    totals: {
      gross: num(raw.totals?.gross),
      discount: num(raw.totals?.discount),
      returns: num(raw.totals?.returns),
      net: num(raw.totals?.net),
      cogs: num(raw.totals?.cogs),
      returnedCogs: num(raw.totals?.returnedCogs),
      units: num(raw.totals?.units),
      marketing: num(raw.totals?.marketing),
      fulfillment: num(raw.totals?.fulfillment),
      fees: num(raw.totals?.fees),
      contribution: num(raw.totals?.contribution),
      uncostedUnits: num(raw.totals?.uncostedUnits),
      uncostedLines: num(raw.totals?.uncostedLines),
    },
  };
}

let cachedNative: ProductPnlNative | null | undefined;

function loadNative(): ProductPnlNative | null {
  if (cachedNative !== undefined) return cachedNative;
  const candidates = [
    process.env.ANALYTICS_COMPUTE_NATIVE_PATH,
    '@ecomate/analytics-compute',
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(candidate);
      if (typeof mod?.computeProductPnlAsync === 'function') {
        cachedNative = mod as ProductPnlNative;
        return cachedNative;
      }
    } catch {
      /* try next candidate; absence = JS fallback, never a boot failure */
    }
  }
  cachedNative = null;
  return null;
}

/** Test seam: inject a fake native (or null) without a .node artifact. */
export function __setProductPnlNativeForTests(
  native: ProductPnlNative | null | undefined,
): void {
  cachedNative = native;
}

export interface ProductPnlEngine {
  computeProductPnl(input: ProductPnlInput): Promise<ProductPnlResult>;
  lastEngine(): 'rust-native' | 'js-fallback';
}

export function createProductPnlEngine(jsFallback: JsCompute): ProductPnlEngine {
  let last: 'rust-native' | 'js-fallback' = 'js-fallback';
  return {
    async computeProductPnl(input) {
      if (process.env[PRODUCT_PNL_RUST_FLAG] === '1') {
        const native = loadNative();
        if (native) {
          try {
            const out = await native.computeProductPnlAsync(
              productPnlInputToNativeJson(input),
            );
            last = 'rust-native';
            return productPnlResultFromNativeJson(out);
          } catch {
            /* fall through to JS — never fail the request on native */
          }
        }
      }
      last = 'js-fallback';
      return jsFallback(input);
    },
    lastEngine: () => last,
  };
}
