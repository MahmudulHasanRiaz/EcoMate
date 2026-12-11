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
 *
 * Shadow parity: `ANALYTICS_PRODUCT_PNL_RUST_PARITY=1` computes BOTH
 * engines, logs a diff SUMMARY only (status, max abs diff, mismatched
 * field names, row counts — never tenant ids, names or amounts), and
 * always serves the JS result, even if `ANALYTICS_PRODUCT_PNL_RUST=1`
 * is also set. Parity therefore cannot change served numbers; it only
 * proves (or disproves) that flipping the Rust flag is safe.
 */
import type {
  ProductPnlInput,
  ProductPnlResult,
} from './analytics-products.service';

export const PRODUCT_PNL_RUST_FLAG = 'ANALYTICS_PRODUCT_PNL_RUST';
export const PRODUCT_PNL_PARITY_FLAG = 'ANALYTICS_PRODUCT_PNL_RUST_PARITY';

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

// ---------------------------------------------------------------------------
// Exact-decimal parity comparison (shadow mode).
//
// JS results are f64 numbers; Rust results arrive as decimal strings and
// are converted to numbers by productPnlResultFromNativeJson. Comparing
// with float subtraction would reintroduce the very error being measured
// (0.1 + 0.2 !== 0.3), so diffs are computed with exact decimal
// arithmetic on the shortest round-trip decimal form of each value
// (String(n) for JS numbers — the same form moneyString sends native).
// Classification: every numeric diff exactly 0 => 'exact'; all diffs
// <= 0.01 (one paisa, the documented f64-vs-Decimal deviation) =>
// 'within-tolerance'; anything else — including row-count, boolean-flag
// or order-incidence-set mismatches, which tolerance never excuses —
// => 'mismatch'. The summary carries field NAMES and counts only, so it
// is safe to log: no product/order ids, names, or amounts.
// ---------------------------------------------------------------------------

export const PRODUCT_PNL_PARITY_TOLERANCE = '0.01';

interface DecimalParts {
  /** Signed integer of all digits. */
  digits: bigint;
  /** Fractional decimal places (digits / 10^scale). */
  scale: number;
}

function parseDecimal(value: number | string): DecimalParts | null {
  const s = typeof value === 'number' ? String(value) : value.trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || (m[2] === '' && !m[3])) return null;
  const frac = m[3] ?? '';
  let digits = BigInt((m[2] || '0') + frac || '0');
  if (m[1] === '-') digits = -digits;
  let scale = frac.length - Number(m[4] ?? 0);
  if (scale < 0) {
    digits *= pow10(-scale);
    scale = 0;
  }
  return { digits, scale };
}

function pow10(n: number): bigint {
  // Explicit loop: `10n ** BigInt(n)` transpiles to Math.pow under
  // pre-ES2016 targets, which throws on BigInt operands.
  let out = 1n;
  for (let i = 0; i < n; i += 1) out *= 10n;
  return out;
}

function scaledDigits(p: DecimalParts, scale: number): bigint {
  return p.digits * pow10(scale - p.scale);
}

/** Exact |a - b| as a canonical decimal string, or null if unparseable. */
export function decimalAbsDiff(
  a: number | string,
  b: number | string,
): string | null {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  if (!pa || !pb) return null;
  const scale = Math.max(pa.scale, pb.scale);
  const da = scaledDigits(pa, scale);
  const db = scaledDigits(pb, scale);
  const diff = da > db ? da - db : db - da;
  if (diff === 0n) return '0';
  let s = diff.toString().padStart(scale + 1, '0');
  if (scale > 0) {
    s = `${s.slice(0, -scale)}.${s.slice(-scale)}`.replace(/\.?0+$/, '');
  }
  return s;
}

/** Exact a > b for non-negative decimal strings (diffs / tolerance). */
function decimalGt(a: string, b: string): boolean {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  if (!pa || !pb) return false;
  const scale = Math.max(pa.scale, pb.scale);
  return scaledDigits(pa, scale) > scaledDigits(pb, scale);
}

export interface ProductPnlParitySummary {
  status: 'exact' | 'within-tolerance' | 'mismatch';
  tolerance: string;
  /** Largest exact-decimal abs diff across compared numeric fields. */
  maxAbsDiff: string;
  comparedFields: number;
  /** Field names only (deduplicated) — never ids or amounts. */
  mismatchedFields: string[];
  variantCount: { js: number; rust: number };
  uncostedCount: { js: number; rust: number };
}

const VARIANT_NUMERIC_FIELDS = [
  'gross',
  'discount',
  'returns',
  'cogs',
  'returnedCogs',
  'units',
  'returnedUnits',
  'marketing',
  'fulfillment',
  'fees',
  'uncostedUnits',
  'uncostedLines',
] as const;
const TOTAL_NUMERIC_FIELDS = [
  'gross',
  'discount',
  'returns',
  'net',
  'cogs',
  'returnedCogs',
  'units',
  'marketing',
  'fulfillment',
  'fees',
  'contribution',
  'uncostedUnits',
  'uncostedLines',
] as const;

export function compareProductPnlParity(
  js: ProductPnlResult,
  rust: ProductPnlResult,
): ProductPnlParitySummary {
  const mismatched = new Set<string>();
  let compared = 0;
  let maxAbsDiff = '0';
  let structuralMismatch = false;

  const compareNumeric = (field: string, a: number, b: number) => {
    compared += 1;
    const diff = decimalAbsDiff(a, b);
    if (diff === null) {
      mismatched.add(field);
      structuralMismatch = true;
      return;
    }
    if (decimalGt(diff, maxAbsDiff)) maxAbsDiff = diff;
    if (decimalGt(diff, PRODUCT_PNL_PARITY_TOLERANCE)) {
      mismatched.add(field);
    }
  };

  for (const f of TOTAL_NUMERIC_FIELDS) {
    compareNumeric(`totals.${f}`, js.totals[f], rust.totals[f]);
  }

  const keyOf = (v: { productId: string; variantId: string | null }) =>
    JSON.stringify([v.productId, v.variantId]);
  const rustByKey = new Map(rust.variants.map((v) => [keyOf(v), v]));
  if (js.variants.length !== rust.variants.length) {
    structuralMismatch = true;
    mismatched.add('variants.count');
  }
  for (const jv of js.variants) {
    const rv = rustByKey.get(keyOf(jv));
    if (!rv) {
      structuralMismatch = true;
      mismatched.add('variants.missing');
      continue;
    }
    for (const f of VARIANT_NUMERIC_FIELDS) {
      compareNumeric(`variants.${f}`, jv[f], rv[f]);
    }
    for (const f of ['missingShippingCost', 'missingFee'] as const) {
      compared += 1;
      if (jv[f] !== rv[f]) {
        structuralMismatch = true;
        mismatched.add(`variants.${f}`);
      }
    }
    for (const f of ['recognisedOrders', 'returnOrders'] as const) {
      compared += 1;
      const jsSet = new Set(jv[f]);
      const rustSet = new Set(rv[f]);
      if (
        jsSet.size !== rustSet.size ||
        [...jsSet].some((id) => !rustSet.has(id))
      ) {
        structuralMismatch = true;
        mismatched.add(`variants.${f}`);
      }
    }
  }

  const rustUncosted = new Map(
    rust.uncostedLines.map((l) => [l.orderItemId, l]),
  );
  if (js.uncostedLines.length !== rust.uncostedLines.length) {
    structuralMismatch = true;
    mismatched.add('uncostedLines.count');
  }
  for (const jl of js.uncostedLines) {
    const rl = rustUncosted.get(jl.orderItemId);
    if (
      !rl ||
      rl.productId !== jl.productId ||
      rl.variantId !== jl.variantId
    ) {
      structuralMismatch = true;
      mismatched.add('uncostedLines.missing');
      continue;
    }
    compareNumeric('uncostedLines.quantity', jl.quantity, rl.quantity);
    compareNumeric('uncostedLines.lineNet', jl.lineNet, rl.lineNet);
  }

  const status =
    structuralMismatch || mismatched.size > 0
      ? 'mismatch'
      : maxAbsDiff === '0'
        ? 'exact'
        : 'within-tolerance';
  return {
    status,
    tolerance: PRODUCT_PNL_PARITY_TOLERANCE,
    maxAbsDiff,
    comparedFields: compared,
    mismatchedFields: [...mismatched].sort(),
    variantCount: { js: js.variants.length, rust: rust.variants.length },
    uncostedCount: {
      js: js.uncostedLines.length,
      rust: rust.uncostedLines.length,
    },
  };
}

/** One-line, tenant-data-free shadow log line. */
export function formatProductPnlParitySummary(
  s: ProductPnlParitySummary,
): string {
  return (
    `[analytics-product-pnl] parity status=${s.status} ` +
    `maxAbsDiff=${s.maxAbsDiff} tolerance=${s.tolerance} ` +
    `comparedFields=${s.comparedFields} ` +
    `mismatchedFields=${s.mismatchedFields.join(',') || 'none'} ` +
    `variants=${s.variantCount.js}/${s.variantCount.rust} ` +
    `uncosted=${s.uncostedCount.js}/${s.uncostedCount.rust}`
  );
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
  lastEngine(): 'rust-native' | 'js-fallback' | 'js-shadow-parity';
}

export interface ProductPnlEngineOptions {
  /** Shadow-parity / native-failure summary sink (default console). */
  log?: (line: string) => void;
}

export function createProductPnlEngine(
  jsFallback: JsCompute,
  options: ProductPnlEngineOptions = {},
): ProductPnlEngine {
  const log =
    options.log ??
    ((line: string) => {
      // eslint-disable-next-line no-console
      console.info(line);
    });
  let last: 'rust-native' | 'js-fallback' | 'js-shadow-parity' =
    'js-fallback';
  return {
    async computeProductPnl(input) {
      // Shadow parity first: compute both, log the summary, serve JS.
      // It wins over the Rust flag so a parity run can never change
      // served numbers while proving the flip.
      if (process.env[PRODUCT_PNL_PARITY_FLAG] === '1') {
        const js = jsFallback(input);
        last = 'js-shadow-parity';
        const native = loadNative();
        if (!native) {
          log('[analytics-product-pnl] parity status=native-absent');
          return js;
        }
        try {
          const out = await native.computeProductPnlAsync(
            productPnlInputToNativeJson(input),
          );
          log(
            formatProductPnlParitySummary(
              compareProductPnlParity(
                js,
                productPnlResultFromNativeJson(out),
              ),
            ),
          );
        } catch {
          // Summary only — the error itself may echo input fragments.
          log('[analytics-product-pnl] parity status=native-error');
        }
        return js;
      }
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
            log(
              '[analytics-product-pnl] native failed, falling back to JS',
            );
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
