/**
 * Rust compute-core adapter — NestJS side of `apps/analytics-compute`.
 *
 * Calls the Rust core when a native binding is present and falls back to
 * the existing JS implementation otherwise, behind the existing service
 * interfaces, so controllers/DTOs do not change. This file is the ONLY new
 * backend file in this piece: it does NOT change any call site (sibling
 * pieces own those) and does NOT rewrite `metric-contract.ts`.
 *
 * Design (current napi-rs guidance, 2026):
 * - Coarse-grained calls: one call carries the whole cohort as a single
 *   JSON string — never per-order calls.
 * - CPU work off the event loop: the native entry point is an napi-rs
 *   `AsyncTask` (libuv worker pool) returning a `Promise`; the adapter
 *   never calls the native *sync* entry point on the hot path.
 * - Errors cross as `Error`s: a rejected native Promise is surfaced as a
 *   thrown error, exactly like the TS `computePnl` throw (e.g. an
 *   inverted marketing period). A native failure never fails the request
 *   outright at the adapter level — see `computePnl` below: on a native
 *   error the adapter falls back to JS and records the failure, because a
 *   correct P&L from JS beats a failed request. (If the JS fallback also
 *   throws, that error propagates, as today.)
 * - Money crosses the boundary as STRINGS, never `f64` (current
 *   rust_decimal guidance: parse from strings / build from integers;
 *   `Decimal::from_f64(0.1)` hides what the float really held). The
 *   adapter stringifies each JS number with `String(n)` — the shortest
 *   round-trip decimal — so `0.1` arrives in Rust as `"0.1"`, not as the
 *   binary float. Non-finite JS numbers map to `"0"`: TS
 *   `allocateDiscount` clamps non-finite grosses to 0 the same way, and
 *   a NaN price in TS would NaN-poison the whole P&L total, which the
 *   Rust core refuses to reproduce (documented deviation, garbage-in).
 * - Dates cross as ISO strings (`toISOString()`); an unparseable
 *   timeline timestamp is passed through raw so Rust coerces it to
 *   undated, matching the TS `new Date('not-a-date')` → null rule.
 *
 * Loading: the native binding is probed EAGERLY when the engine is
 * created (service construction, i.e. Nest startup) and cached, so the
 * startup log always carries exactly one line proving which engine
 * serves P&L — native loaded (with the candidate that loaded) or JS
 * fallback (with every candidate's load failure reason). Before this,
 * loading was lazy (first P&L request), so a healthy startup log had
 * no analytics-compute line at all and proved nothing. Candidates,
 * in order: `ANALYTICS_COMPUTE_NATIVE_PATH` (explicit path, e.g. CI or a
 * local `napi build` output), the `@ecomate/analytics-compute` package
 * (future npm packaging of the crate), and the crate's local
 * `analytics-compute.node` next to this file's compiled output. Any load
 * failure — missing file, wrong platform, version skew — leaves the
 * adapter on the JS implementation with a single warn log. There is no
 * hard dependency on the native artifact: the backend boots and serves
 * correct P&L with or without it.
 *
 * The JS fallback is INJECTED (`createPnlComputeEngine(computePnl)`)
 * rather than imported: importing `computePnl` from
 * `analytics-pnl.service` here would create a service → adapter →
 * service runtime cycle once the service wires this adapter in. The
 * factory keeps this module dependency-free (type-only imports).
 */

import type {
  PnlInput,
  PnlResult,
} from './analytics-pnl.service';

/** Structural shape of the napi-rs binding (`#[napi]` exports —
 * napi-derive exposes Rust snake_case as JS camelCase, verified against
 * the built .node: `computePnlAsync` / `computePnlSync`). */
export interface AnalyticsComputeNative {
  /** AsyncTask entry point — runs on the libuv worker pool. */
  computePnlAsync(input: string): Promise<string>;
  /** Sync entry point — NOT used on the hot path (would block the loop). */
  computePnlSync(input: string): string;
}

export interface PnlComputeEngine {
  /** Native when available, JS fallback otherwise. Never throws for a
   * native-side failure alone — falls back to JS (see module docs). */
  computePnl(input: PnlInput): Promise<PnlResult>;
  /** True once a native binding has loaded successfully. */
  isNative(): boolean;
  /** Engine in use for the last call (`'rust-native' | 'js-fallback'`). */
  lastEngine(): 'rust-native' | 'js-fallback';
}

type JsComputePnl = (input: PnlInput) => PnlResult;

// ---------------------------------------------------------------------------
// Wire conversion: PnlInput -> native JSON (money as strings, dates ISO)
// ---------------------------------------------------------------------------

function moneyString(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return String(n);
}

function dateString(d: Date | string | null | undefined): string | null {
  if (d === null || d === undefined) return null;
  if (d instanceof Date) {
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const parsed = new Date(d);
  // Valid date strings normalise to ISO; unparseable strings pass through
  // raw so Rust coerces them to undated (TS `new Date(...)` → null rule).
  return Number.isNaN(parsed.getTime()) ? d : parsed.toISOString();
}

/**
 * Convert a service `PnlInput` to the native wire shape. The shape is the
 * Rust structs' serde shape (camelCase); only the leaf representations
 * change: money → string, dates → ISO string (or null).
 */
export function pnlInputToNativeJson(input: PnlInput): string {
  const wire = {
    range: [
      input.range.start.toISOString(),
      input.range.end.toISOString(),
    ],
    orders: input.orders.map((o) => ({
      id: o.id,
      total: moneyString(o.total),
      subtotal: moneyString(o.subtotal),
      shippingCharge: moneyString(o.shippingCharge),
      discount: moneyString(o.discount),
      discountType: o.discountType,
      status: o.status,
      timeline: (o.timeline ?? []).map((e) => ({
        status: e.status,
        timestamp: dateString(e.timestamp as unknown as Date | string),
      })),
      dispatchDeliveredAt: o.dispatchDeliveredAt
        ? o.dispatchDeliveredAt.toISOString()
        : null,
      createdAt: o.createdAt ? o.createdAt.toISOString() : null,
      paymentOptionType: o.paymentOptionType ?? null,
      shippingCost:
        o.shippingCost === null || o.shippingCost === undefined
          ? null
          : moneyString(o.shippingCost),
      shippingCostSource: o.shippingCostSource ?? null,
      items: (o.items ?? []).map((i) => ({
        productId: i.productId ?? null,
        variantId: i.variantId ?? null,
        price: moneyString(i.price),
        quantity: moneyString(i.quantity),
        costSnapshot:
          i.costSnapshot === null || i.costSnapshot === undefined
            ? null
            : moneyString(i.costSnapshot),
        costType: i.costType ?? null,
        isManual: !!i.isManual,
        manualName: i.manualName ?? null,
        addonAmount: moneyString(i.addonAmount ?? 0),
        addonCostAmount: moneyString(i.addonCostAmount ?? 0),
      })),
      payments: (o.payments ?? []).map((p) => ({
        amount: moneyString(p.amount),
        status: p.status,
        gatewayCode: p.gatewayCode,
        feeAmount:
          p.feeAmount === null || p.feeAmount === undefined
            ? null
            : moneyString(p.feeAmount),
        createdAt: p.createdAt.toISOString(),
      })),
      refunds: (o.refunds ?? []).map((r) => ({
        amount: moneyString(r.amount),
        status: r.status,
        processedAt: r.processedAt ? r.processedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      })),
      receivedReturns: (o.receivedReturns ?? []).map((r) => ({
        id: r.id,
        status: r.status,
        receivedAt: dateString(r.receivedAt as unknown as Date | string | null),
        items: Array.isArray(r.items)
          ? (r.items as any[]).map((it) => ({
              productId: it.productId ?? null,
              variantId: it.variantId ?? null,
              quantity: moneyString(Number(it.quantity ?? 0)),
              damagedQuantity: moneyString(Number(it.damagedQuantity ?? 0)),
              damageLog: Array.isArray(it.damageLog)
                ? it.damageLog.map((e: any) => ({
                    qty: moneyString(Number(e.qty ?? 0)),
                    at: dateString(e.at),
                    phase: e.phase === 'later' ? 'later' : 'receive',
                  }))
                : [],
            }))
          : [],
      })),
      codCollection: o.codCollection
        ? {
            state: o.codCollection.state,
            amountCollected:
              o.codCollection.amountCollected === null ||
              o.codCollection.amountCollected === undefined
                ? null
                : moneyString(o.codCollection.amountCollected),
            amountRetained:
              o.codCollection.amountRetained === null ||
              o.codCollection.amountRetained === undefined
                ? null
                : moneyString(o.codCollection.amountRetained),
            deliveryChargeRetained:
              o.codCollection.deliveryChargeRetained === null ||
              o.codCollection.deliveryChargeRetained === undefined
                ? null
                : moneyString(o.codCollection.deliveryChargeRetained),
            fulfillmentMargin:
              o.codCollection.fulfillmentMargin === null ||
              o.codCollection.fulfillmentMargin === undefined
                ? null
                : moneyString(o.codCollection.fulfillmentMargin),
            reason: (o.codCollection as any).reason ?? null,
          }
        : null,
    })),
    bookedOrders: input.bookedOrders.map((b) => ({
      createdAt: b.createdAt.toISOString(),
      total: moneyString(b.total),
    })),
    cashPayments: input.cashPayments.map((p) => ({
      amount: moneyString(p.amount),
      status: p.status,
      gatewayCode: p.gatewayCode,
      feeAmount:
        p.feeAmount === null || p.feeAmount === undefined
          ? null
          : moneyString(p.feeAmount),
      createdAt: p.createdAt.toISOString(),
    })),
    consumptions: input.consumptions.map((c) => ({
      calculatedCost: moneyString(c.calculatedCost),
      // spendDate is Date | string | null (MarketingConsumptionRow) — same
      // TS2551 as the expenseDate below; normalise through dateString.
      spendDate: dateString(c.spendDate),
    })),
    expenses: input.expenses.map((e) => ({
      amount: moneyString(e.amount),
      taxAmount: moneyString(e.taxAmount),
      // expenseDate is Date | string at the boundary (Piece D left a
      // TS2551 here): normalise through the shared date helper instead
      // of calling .toISOString() on the union. An unparseable value
      // yields null, which the native side rejects and the engine then
      // falls back to JS for — never a throw on the hot path.
      expenseDate: dateString(e.expenseDate as unknown as Date | string),
    })),
  };
  return JSON.stringify(wire);
}

/**
 * Convert native `PnlResult` JSON back to the service shape. Rust
 * serializes every `Decimal` as a string; this walks the result and
 * converts numeric strings to JS numbers. The only strings in a
 * `PnlResult` are Decimal amounts, state enums (`'actual'`, …) and the
 * `operands` labels — the regex matches only plain decimal literals, so
 * enums and labels pass through untouched.
 */
export function nativeJsonToPnlResult(json: string): PnlResult {
  const parsed: unknown = JSON.parse(json);
  const convert = (v: unknown): unknown => {
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) {
      return Number(v);
    }
    if (Array.isArray(v)) return v.map(convert);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = convert(val);
      }
      return out;
    }
    return v;
  };
  return convert(parsed) as PnlResult;
}

// ---------------------------------------------------------------------------
// Native loading (eager probe at engine creation, cached, never fatal)
// ---------------------------------------------------------------------------

let nativeBinding: AnalyticsComputeNative | null | undefined;
let nativeLoadWarned = false;

function tryRequire(
  path: string,
): { binding: AnalyticsComputeNative } | { error: string } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const mod = require(path);
    const candidate = (mod as any)?.default ?? mod;
    if (
      candidate &&
      typeof candidate.computePnlAsync === 'function'
    ) {
      return { binding: candidate as AnalyticsComputeNative };
    }
    return { error: 'module loaded but computePnlAsync export missing' };
  } catch (err) {
    // Reason only (error code + first message line): paths, never secrets.
    const e = err as NodeJS.ErrnoException;
    const firstLine = (e?.message ?? String(err)).split('\n')[0].slice(0, 200);
    return { error: e?.code ? `${e.code}: ${firstLine}` : firstLine };
  }
}

function loadNative(): AnalyticsComputeNative | null {
  if (nativeBinding !== undefined) return nativeBinding;
  const candidates: string[] = [];
  if (process.env.ANALYTICS_COMPUTE_NATIVE_PATH) {
    candidates.push(process.env.ANALYTICS_COMPUTE_NATIVE_PATH);
  }
  candidates.push(
    '@ecomate/analytics-compute',
    // Baked into the backend image by the Dockerfile Rust stage at
    // /app/analytics-compute/analytics-compute.node (also set as
    // ANALYTICS_COMPUTE_NATIVE_PATH there); resolved relative to the
    // compiled backend (dist/business-analytics -> /app). The platform
    // variants cover a crate-local `cargo build --features napi` output
    // copied next to the crate during local development.
    '../../analytics-compute/analytics-compute.node',
    '../../analytics-compute/analytics-compute.linux-x64-musl.node',
    '../../analytics-compute/analytics-compute.linux-x64-gnu.node',
  );
  const failures: string[] = [];
  for (const candidate of candidates) {
    const result = tryRequire(candidate);
    if ('error' in result) {
      failures.push(`${candidate} (${result.error})`);
      continue;
    }
    const loaded = result.binding;
    nativeBinding = loaded;
    // One info line at first load: staging logs must be able to prove
    // the Rust engine is actually serving (vs silently on JS fallback).
    // eslint-disable-next-line no-console
    console.log(
      `[analytics-compute] native Rust binding loaded (${candidate}); P&L compute via Rust, JS fallback retained.`,
    );
    return loaded;
  }
  nativeBinding = null;
  if (!nativeLoadWarned) {
    nativeLoadWarned = true;
    // Single warn WITH the reason per candidate: native is an
    // optimisation, not a requirement, but a silent fallback must
    // never be indistinguishable from a missing file vs a broken
    // (e.g. glibc-on-musl) artifact in the startup log.
    // eslint-disable-next-line no-console
    console.warn(
      '[analytics-compute] native binding NOT loaded; using JS computePnl fallback. ' +
        `Tried: ${failures.join('; ')}. ` +
        'Build it with `cargo build --release --features napi` in apps/analytics-compute (see its README), or set ANALYTICS_COMPUTE_NATIVE_PATH.',
    );
  }
  return null;
}

/** Test/ops seam: forget the cached load decision (next call re-probes). */
export function resetNativeBindingCacheForTests(): void {
  nativeBinding = undefined;
  nativeLoadWarned = false;
}

// ---------------------------------------------------------------------------
// Engine factory (no runtime import of the service — fallback is injected)
// ---------------------------------------------------------------------------

export function createPnlComputeEngine(jsFallback: JsComputePnl): PnlComputeEngine {
  // Eager startup probe: the service constructs this engine during
  // Nest init, so loadNative's one success/fallback line lands in the
  // startup log instead of waiting for the first P&L request (which
  // may never come on a quiet staging box). Never throws.
  loadNative();
  let last: 'rust-native' | 'js-fallback' = 'js-fallback';
  return {
    async computePnl(input: PnlInput): Promise<PnlResult> {
      const native = loadNative();
      if (native) {
        try {
          const json = await native.computePnlAsync(pnlInputToNativeJson(input));
          last = 'rust-native';
          return nativeJsonToPnlResult(json);
        } catch (err) {
          // Native failed (bad input shape, compute error, binding fault):
          // fall back to JS and keep serving. The error is logged once per
          // call site's logger would be ideal; console.warn keeps this
          // module logger-free.
          // eslint-disable-next-line no-console
          console.warn(
            '[analytics-compute] native compute failed, falling back to JS:',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      last = 'js-fallback';
      return jsFallback(input);
    },
    isNative(): boolean {
      return loadNative() !== null;
    },
    lastEngine(): 'rust-native' | 'js-fallback' {
      return last;
    },
  };
}

// ---------------------------------------------------------------------------
// Parity comparison (rollout / ops helper, not the hot path)
// ---------------------------------------------------------------------------

/**
 * Compare a native result against the JS result field-by-field.
 * Money fields must agree to the paisa: |diff| < 0.005 (half a paisa).
 * Exact equality is wrong here — the JS engine sums in f64 and leaves
 * dust (478.70000000000005) where Rust Decimal is exact (478.7); a real
 * one-paisa divergence (0.01) still fails. Ratios (`actualPct`,
 * margins, `recognitionRate`) compare within 1e-9 relative tolerance,
 * because the Rust ratios are exact `Decimal` divisions while the TS
 * ones are `f64`. Returns human-readable mismatches (empty = identical
 * within tolerance).
 */
export function comparePnlResults(a: PnlResult, b: PnlResult): string[] {
  const mismatches: string[] = [];
  const ratioPaths = new Set([
    'coverage.cogs.actualPct',
    'coverage.cogs.estimatedPct',
    'margins.gross',
    'margins.contribution',
    'margins.operating',
    'margins.net',
    'strip.recognitionRate',
  ]);
  const walk = (x: unknown, y: unknown, path: string): void => {
    if (typeof x === 'number' && typeof y === 'number') {
      if (Number.isNaN(x) || Number.isNaN(y)) {
        if (!(Number.isNaN(x) && Number.isNaN(y))) {
          mismatches.push(`${path}: NaN mismatch (${x} vs ${y})`);
        }
        return;
      }
      if (ratioPaths.has(path)) {
        const tol = 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
        if (Math.abs(x - y) > tol) {
          mismatches.push(`${path}: ${x} vs ${y} (ratio)`);
        }
      } else if (Math.abs(x - y) >= 0.005) {
        mismatches.push(`${path}: ${x} vs ${y}`);
      }
      return;
    }
    if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') {
      if (x !== y) mismatches.push(`${path}: ${String(x)} vs ${String(y)}`);
      return;
    }
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) {
        mismatches.push(`${path}: array shape differs`);
        return;
      }
      x.forEach((v, i) => walk(v, y[i], `${path}[${i}]`));
      return;
    }
    const xo = x as Record<string, unknown>;
    const yo = y as Record<string, unknown>;
    for (const key of new Set([...Object.keys(xo), ...Object.keys(yo)])) {
      walk(xo[key], yo[key], path ? `${path}.${key}` : key);
    }
  };
  walk(a, b, '');
  return mismatches;
}
