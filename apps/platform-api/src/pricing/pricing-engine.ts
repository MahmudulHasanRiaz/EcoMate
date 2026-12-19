/**
 * The billing engine (design §4) — ONE pure function, no DB access.
 *
 * All money math lives here: input = effective pricing + usage + period,
 * output = invoice lines + a computation trace. Jobs, previews and tests
 * all call the same function, so the console preview can never disagree
 * with the invoice.
 *
 * Formula (per period, metered component):
 *   billableUnits = max(0, usage[metric] - included)
 *   meteredCharge = billableUnits × ratePerUnit
 *   meteredTotal  = max(minimumMonthly ?? 0, meteredCharge)
 * Total = baseFee + Σ add-on fees + meteredTotal + Σ priced-limit fees.
 *
 * Priced-limit fees (R-5): for each configured priced limit,
 *   excess = max(0, held[limitKey] - included)
 *   fee    = excess × unitPrice
 * where held is the MAXIMUM held in the period (computed by billing,
 * 2C). A missing held reading throws — a priced-limit fee is never
 * billed from a guessed number (§4.4, same as metered usage).
 *
 * Rounding: each line round2 (the existing rule); the total is the sum of
 * the lines. Unused `included` units do NOT roll over.
 */
import {
  FeaturePricePeriod,
  MeteringConfig,
  PricingDocument,
  isMeterKey,
  parsePricingDocument,
} from './pricing-document';

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** A value in the trace, with the source that produced it. */
export interface TraceValue {
  value: number | null;
  /** 'plan' | 'override' | 'purchase:<feeKey>' | 'addon:<name>'. */
  source: string;
}

export interface AddOnTrace {
  name: string;
  baseFee: number;
  /** Catalog price before package/tenant override + period conversion. */
  catalogFee?: number;
  /** 'catalog' | 'package' | 'tenant-override' | 'included-in-package' | 'one-time' */
  priceSource?: string;
  period?: string;
  usage?: number;
  ratePerUnit?: TraceValue;
  minimumMonthly?: TraceValue;
  meteredCharge?: number;
}

/** One priced-limit fee (R-5), as traced. */
export interface PricedLimitTrace {
  limitKey: string;
  included: number;
  /** Maximum held in the period (billing input). */
  held: number;
  excess: number;
  unitPrice: number;
  fee: number;
}

export interface PricingTrace {
  planName: string;
  period: { start: string; end: string };
  baseFee: TraceValue;
  billingCycle?: string;
  ratePerUnit?: TraceValue;
  minimumMonthly?: TraceValue;
  minimumApplied?: number;
  /** 0..1 when the minimum was pro-rated (mid-period close-out, §4.5). */
  minimumProrationFactor?: number;
  included?: number;
  usage?: Record<string, number>;
  billableUnits?: number;
  meteredCharge?: number;
  addOns?: AddOnTrace[];
  /** Priced-limit fees (R-5), one row per configured limit. */
  pricedLimits?: PricedLimitTrace[];
  /** Σ priced-limit fees (0 when none configured). */
  pricedLimitTotal?: number;
  /** Included units are per-period and never roll over (§4.2). */
  includedUnitsRollover: false;
}

export interface EngineLine {
  description: string;
  /** Always 1: the line amount is the engine's round2'd charge, so the
   * invoice total can never drift from the computed total by unit-price
   * rounding (a 4dp rate × quantity would round twice). The description
   * carries the rate and the unit count for transparency. */
  quantity: 1;
  unitPrice: number;
}

export interface PricingEngineOutput {
  lines: EngineLine[];
  total: number;
  trace: PricingTrace;
}

/** An active add-on with its resolved pricing (engine input). */
export interface ResolvedAddOn {
  name: string;
  baseFee: number;
  metering?: MeteringConfig;
  /** Feature keys this add-on grants (package override matching). */
  features?: string[];
  /** The add-on's own price period. Absent = same as plan period. */
  period?: FeaturePricePeriod;
  periodDays?: number;
  /** Plan already includes every feature this add-on grants: never charge. */
  includedInPackage?: boolean;
  /** Per-tenant negotiated price/interval (SubscriptionAddOn
   * override): most specific source — beats package featurePrices
   * and included-in-package. Metering-only overrides leave this
   * unset so the base fee keeps catalog/package resolution. */
  priceOverridden?: boolean;
  /** Catalog price x quantity, for the trace when baseFee is an
   * override. Defaults to baseFee. */
  catalogFee?: number;
}

/** Days in a price period (MONTHLY=30.4375 avg, YEARLY=365.25). */
export function periodDaysOf(
  period: FeaturePricePeriod,
  periodDays?: number,
): number | null {
  if (period === 'ONE_TIME') return null;
  if (period === 'YEARLY') return 365.25;
  if (period === 'CUSTOM_DAYS') return Math.max(1, periodDays ?? 30);
  return 30.4375;
}

/**
 * Convert a per-feature price to the amount for one plan period.
 * ONE_TIME converts to 0 recurring (charged once at attach/purchase).
 */
export function feeForPlanPeriod(
  amount: number,
  period: FeaturePricePeriod,
  periodDays: number | undefined,
  planPeriodDays: number,
): number {
  const days = periodDaysOf(period, periodDays);
  if (days === null) return 0;
  // Same-period exactness: a monthly price on a monthly plan (28-31d)
  // is exactly the catalog amount, never day-prorated.
  if (period === 'MONTHLY' && planPeriodDays >= 28 && planPeriodDays <= 31) {
    return round2(amount);
  }
  if (period === 'YEARLY' && planPeriodDays >= 365 && planPeriodDays <= 366) {
    return round2(amount);
  }
  if (period === 'CUSTOM_DAYS' && Math.round(planPeriodDays) === Math.round(days)) {
    return round2(amount);
  }
  if (!Number.isFinite(planPeriodDays) || planPeriodDays <= 0) return round2(amount);
  return round2((amount * planPeriodDays) / days);
}

export interface PricingEngineInput {
  /** Effective pricing (§4.1): version pricing with overrides + purchase
   * effects already applied. Use resolveEffectivePricing to build it. */
  pricing: PricingDocument;
  /** Sources for the traced values (from resolveEffectivePricing). */
  sources?: {
    baseFee?: string;
    ratePerUnit?: string;
    minimumMonthly?: string;
  };
  addOns: ResolvedAddOn[];
  /** Meter readings for the period, keyed by meter key. */
  usage: Record<string, number>;
  /**
   * Maximum held per limit key for the period (billing input, 2C).
   * Required for every configured priced limit — a missing reading
   * throws, fail-closed, like a missing meter reading.
   */
  heldLimits?: Record<string, number>;
  period: { start: Date; end: Date };
  planName: string;
  /** 'monthly' | 'yearly' | '7-day' — the invoice line label. */
  intervalLabel: string;
  /** Pre-formatted period range for the line descriptions. */
  periodLabel: string;
  /**
   * 0..1 factor scaling the minimum (mid-period plan-change close-out,
   * §4.5: minimum × usedDays / totalDays). 1 (or omitted) = full minimum.
   */
  minimumProrationFactor?: number;
}

/**
 * Meters whose readings are fractional by nature and must NEVER be
 * floored at compute time: storage is billed in GB-months (the average
 * of daily gauges), so `Math.floor(used)` would silently drop up to
 * just under 1 GB-month of billable usage per period. Count meters
 * (orders, events, SWU, …) are integers and keep the floor — a
 * fractional order count cannot exist, and flooring there is the
 * documented rounding rule, not a precision loss.
 */
const FLOAT_METERS: readonly string[] = ['storage_gb_months'];

/** Display a meter reading: 2dp for float meters, floored for counts. */
function formatUsed(used: number, metric: string): string {
  if ((FLOAT_METERS as readonly string[]).includes(metric)) {
    return String(Math.round(used * 100) / 100);
  }
  return String(Math.floor(used));
}

function formatRate(rate: number): string {
  // 10 -> "10", 1.5 -> "1.5", 0.5 -> "0.5" (no trailing zeros).
  return String(rate);
}

/** Human line labels for priced limits (R-5); unknown keys fall back to `Extra <key>`. */
const PRICED_LIMIT_LABELS: Record<string, string> = {
  staff_users: 'Extra staff seat',
};

/**
 * Metered lines for one metering config (plan or add-on). Returns the
 * lines + the metered total + trace fragments. Throws when the usage
 * reading for the metric is missing — a metered invoice is never created
 * from a guessed number (§4.4).
 */
function meteredComponent(input: {
  metering: MeteringConfig;
  usage: Record<string, number>;
  /** Line prefix: 'Orders' for the plan, '<Add-on> — orders' for add-ons. */
  label: string;
  rateSource: string;
  minimumSource: string;
  minimumProrationFactor?: number;
}): {
  lines: EngineLine[];
  meteredTotal: number;
  billableUnits: number;
  meteredCharge: number;
  minimumApplied: number;
  used: number;
} {
  const { metering, usage } = input;
  if (!isMeterKey(metering.metric)) {
    throw new Error(`Unknown meter key "${metering.metric}"`);
  }
  const used = usage[metering.metric];
  if (used === undefined || !Number.isFinite(used) || used < 0) {
    throw new Error(
      `No usage reading for meter "${metering.metric}" — refusing to bill from a guessed number`,
    );
  }
  const billableUnits = Math.max(
    0,
    // Float meters (storage GB-months) bill the fractional reading —
    // flooring here would drop up to just under 1 GB-month per period.
    // Count meters floor: a fractional order count cannot exist.
    ((FLOAT_METERS as readonly string[]).includes(metering.metric)
      ? used
      : Math.floor(used)) - metering.included,
  );
  const meteredCharge = round2(billableUnits * metering.ratePerUnit);
  const fullMinimum = metering.minimumMonthly ?? 0;
  const factor = input.minimumProrationFactor ?? 1;
  const minimumApplied = round2(fullMinimum * factor);
  const meteredTotal = Math.max(minimumApplied, meteredCharge);

  const lines: EngineLine[] = [];
  if (meteredCharge > 0) {
    lines.push({
      description: `${input.label}: ${formatUsed(used, metering.metric)} × ৳${formatRate(metering.ratePerUnit)} (${metering.included} included)`,
      quantity: 1,
      unitPrice: meteredCharge,
    });
  }
  if (meteredTotal > meteredCharge) {
    lines.push({
      description: input.label.startsWith('Orders')
        ? 'Minimum monthly billing adjustment'
        : `${input.label} — minimum billing adjustment`,
      quantity: 1,
      unitPrice: round2(meteredTotal - meteredCharge),
    });
  }
  return {
    lines,
    meteredTotal,
    billableUnits,
    meteredCharge,
    minimumApplied,
    // Trace keeps the fractional reading for float meters (storage
    // GB-months) and the floored count for count meters.
    used: (FLOAT_METERS as readonly string[]).includes(metering.metric)
      ? used
      : Math.floor(used),
  };
}

export class PricingEngine {
  static compute(input: PricingEngineInput): PricingEngineOutput {
    const pricing = parsePricingDocument(input.pricing);
    const lines: EngineLine[] = [];
    const trace: PricingTrace = {
      planName: input.planName,
      period: {
        start: input.period.start.toISOString(),
        end: input.period.end.toISOString(),
      },
      baseFee: {
        value: pricing.baseFee?.amount ?? 0,
        source: input.sources?.baseFee ?? 'plan',
      },
      billingCycle: pricing.billingCycle,
      includedUnitsRollover: false,
    };
    if (input.minimumProrationFactor !== undefined) {
      trace.minimumProrationFactor = input.minimumProrationFactor;
    }

    const baseFee = pricing.baseFee?.amount ?? 0;
    if (baseFee > 0) {
      lines.push({
        description: `${input.planName} subscription — ${input.intervalLabel} (${input.periodLabel})`,
        quantity: 1,
        unitPrice: round2(baseFee),
      });
    }

    if (pricing.metering) {
      const component = meteredComponent({
        metering: pricing.metering,
        usage: input.usage,
        label: 'Orders',
        rateSource: input.sources?.ratePerUnit ?? 'plan',
        minimumSource: input.sources?.minimumMonthly ?? 'plan',
        minimumProrationFactor: input.minimumProrationFactor,
      });
      lines.push(...component.lines);
      trace.ratePerUnit = {
        value: pricing.metering.ratePerUnit,
        source: input.sources?.ratePerUnit ?? 'plan',
      };
      trace.minimumMonthly = {
        value: pricing.metering.minimumMonthly,
        source: input.sources?.minimumMonthly ?? 'plan',
      };
      trace.minimumApplied = component.minimumApplied;
      trace.included = pricing.metering.included;
      trace.usage = { [pricing.metering.metric]: component.used };
      trace.billableUnits = component.billableUnits;
      trace.meteredCharge = component.meteredCharge;
    }

    // Additional (calendar) meters: same component math, own allowance.
    for (const meter of pricing.meters ?? []) {
      const component = meteredComponent({
        metering: meter,
        usage: input.usage,
        label: meter.metric.replace(/_/g, ' '),
        rateSource: 'plan',
        minimumSource: 'plan',
        minimumProrationFactor: input.minimumProrationFactor,
      });
      lines.push(...component.lines);
      trace.usage = {
        ...(trace.usage ?? {}),
        [meter.metric]: component.used,
      };
    }

    const planPeriodDays =
      (input.period.end.getTime() - input.period.start.getTime()) / 86_400_000;
    const addOnTraces: AddOnTrace[] = [];
    for (const addOn of input.addOns) {
      // Resolution: included-in-package (0, no double charge) >
      // package featurePrices override > catalog add-on price, each
      // converted from its own period to this plan period. ONE_TIME
      // prices never recur.
      let amount = addOn.baseFee;
      let period: FeaturePricePeriod = addOn.period ?? 'MONTHLY';
      let periodDays = addOn.periodDays;
      let priceSource = addOn.period ? 'catalog' : 'catalog-plan-period';
      const override = (pricing.featurePrices ?? []).find((entry) =>
        (addOn.features ?? []).includes(entry.featureKey),
      );
      if (addOn.priceOverridden) {
        // Explicit per-tenant price: charge exactly it (converted
        // from its own period below), never the package price and
        // never zeroed as included-in-package.
        priceSource = 'tenant-override';
      } else if (addOn.includedInPackage || override?.included) {
        amount = 0;
        priceSource = 'included-in-package';
      } else if (override) {
        amount = override.amount;
        period = override.period;
        periodDays = override.periodDays;
        priceSource = 'package';
      }
      const fee =
        priceSource === 'catalog-plan-period'
          ? round2(amount)
          : feeForPlanPeriod(amount, period, periodDays, planPeriodDays);
      if (
        period === 'ONE_TIME' &&
        priceSource !== 'included-in-package' &&
        priceSource !== 'tenant-override'
      ) {
        priceSource = 'one-time';
      }
      const addOnTrace: AddOnTrace = {
        name: addOn.name,
        baseFee: fee,
        catalogFee: round2(addOn.catalogFee ?? addOn.baseFee),
        priceSource,
        period,
      };
      if (fee > 0) {
        lines.push({
          description: `${addOn.name} — ${input.intervalLabel} (${input.periodLabel})`,
          quantity: 1,
          unitPrice: fee,
        });
      }
      if (addOn.metering) {
        const component = meteredComponent({
          metering: addOn.metering,
          usage: input.usage,
          label: `${addOn.name} — orders`,
          rateSource: `addon:${addOn.name}`,
          minimumSource: `addon:${addOn.name}`,
          minimumProrationFactor: input.minimumProrationFactor,
        });
        lines.push(...component.lines);
        addOnTrace.usage = component.used;
        addOnTrace.ratePerUnit = {
          value: addOn.metering.ratePerUnit,
          source: `addon:${addOn.name}`,
        };
        addOnTrace.minimumMonthly = {
          value: addOn.metering.minimumMonthly,
          source: `addon:${addOn.name}`,
        };
        addOnTrace.meteredCharge = component.meteredCharge;
      }
      addOnTraces.push(addOnTrace);
    }
    if (addOnTraces.length > 0) trace.addOns = addOnTraces;

    // Priced-limit fees (R-5): billed per excess unit held above the
    // included amount. The total below is still the sum of the lines —
    // the rounding/trace contract is unchanged.
    if (pricing.pricedLimits && pricing.pricedLimits.length > 0) {
      const pricedLimitTraces: PricedLimitTrace[] = [];
      let pricedLimitTotal = 0;
      for (const limit of pricing.pricedLimits) {
        const heldRaw = input.heldLimits?.[limit.limitKey];
        if (heldRaw === undefined || !Number.isFinite(heldRaw) || heldRaw < 0) {
          throw new Error(
            `No held reading for priced limit "${limit.limitKey}" — refusing to bill from a guessed number`,
          );
        }
        const held = Math.floor(heldRaw);
        const excess = Math.max(0, held - limit.included);
        const fee = round2(excess * limit.unitPrice);
        pricedLimitTotal = round2(pricedLimitTotal + fee);
        if (fee > 0) {
          const label =
            PRICED_LIMIT_LABELS[limit.limitKey] ?? `Extra ${limit.limitKey}`;
          lines.push({
            description: `${label}: (${held}−${limit.included}) × ৳${formatRate(limit.unitPrice)}`,
            quantity: 1,
            unitPrice: fee,
          });
        }
        pricedLimitTraces.push({
          limitKey: limit.limitKey,
          included: limit.included,
          held,
          excess,
          unitPrice: limit.unitPrice,
          fee,
        });
      }
      trace.pricedLimits = pricedLimitTraces;
      trace.pricedLimitTotal = pricedLimitTotal;
    }

    const total = round2(
      lines.reduce((sum, line) => sum + line.unitPrice, 0),
    );
    return { lines, total, trace };
  }
}

/**
 * Resolution order (§4.1): override > purchase > plan.
 *
 * 1. Start from the subscription's PlanVersion.pricing.
 * 2. Apply active one-time purchase effects: a rate_tier purchase
 *    replaces metering.ratePerUnit.
 * 3. Apply TenantPricingOverride rows: per_order_rate replaces
 *    metering.ratePerUnit; minimum_monthly replaces
 *    metering.minimumMonthly. An override of 0 for the minimum means
 *    "no floor" (the engine treats 0 and null identically).
 *
 * Returns the resolved document + the source of each traced value.
 */
export function resolveEffectivePricing(input: {
  versionPricing: unknown;
  overrides: Array<{ key: string; value: number | string }>;
  /** APPLIED rate-tier purchases, oldest first (latest wins). */
  rateTierPurchases: Array<{ feeKey: string; perOrderRate: number }>;
}): {
  pricing: PricingDocument;
  sources: { baseFee: string; ratePerUnit: string; minimumMonthly: string };
} {
  const pricing = parsePricingDocument(input.versionPricing);
  const sources = {
    baseFee: 'plan',
    ratePerUnit: 'plan',
    minimumMonthly: 'plan',
  };

  for (const purchase of input.rateTierPurchases) {
    if (!pricing.metering) continue;
    pricing.metering = {
      ...pricing.metering,
      ratePerUnit: purchase.perOrderRate,
    };
    sources.ratePerUnit = `purchase:${purchase.feeKey}`;
  }

  for (const override of input.overrides) {
    const value = Number(override.value);
    if (!Number.isFinite(value) || value < 0) continue;
    if (override.key === 'base_fee') {
      pricing.baseFee = {
        amount: value,
        currency: pricing.baseFee?.currency ?? 'BDT',
      };
      sources.baseFee = 'override';
      continue;
    }
    if (override.key.startsWith('feature:')) {
      // Tenant-negotiated feature price wins over the package entry;
      // period follows the package entry when one exists, else monthly.
      const featureKey = override.key.slice('feature:'.length);
      const existing = (pricing.featurePrices ?? []).find(
        (entry) => entry.featureKey === featureKey,
      );
      pricing.featurePrices = [
        ...(pricing.featurePrices ?? []).filter(
          (entry) => entry.featureKey !== featureKey,
        ),
        {
          featureKey,
          amount: value,
          period: existing?.period ?? 'MONTHLY',
          periodDays: existing?.periodDays,
          included: value === 0 ? true : existing?.included,
        },
      ];
      continue;
    }
    if (override.key === 'per_order_rate' && pricing.metering) {
      pricing.metering = { ...pricing.metering, ratePerUnit: value };
      sources.ratePerUnit = 'override';
    }
    if (override.key === 'minimum_monthly' && pricing.metering) {
      pricing.metering = { ...pricing.metering, minimumMonthly: value };
      sources.minimumMonthly = 'override';
    }
  }

  return { pricing, sources };
}
