/**
 * Financial ceilings (record §1.2.5; amendment C46 / E4).
 *
 * These are FINANCIAL limits on a tenant's accrued money exposure in a
 * period — NOT usage ceilings and NOT service pauses:
 *   Soft = max(৳2,000, 1.0 × RunRate, FixedTotal + ৳2,000)
 *   Hard = max(৳10,000, 3.0 × RunRate, FixedTotal + ৳10,000)
 * per meter. RunRate is the tenant's expected run rate for the period
 * (BDT); accrued is what they have actually accrued so far.
 * FixedTotal is the contracted fixed charge for the period (plan base
 * fee + add-on fees + metered minimums, i.e. the zero-usage total).
 * Accrued includes that fixed total, so the floors act as headroom
 * ABOVE it: a tenant whose fixed total alone exceeds ৳10,000 (e.g.
 * Advanced + every add-on, last invoice ৳0 on a coupon so the run-rate
 * anchor is ~0) must not sit in permanent hard breach with zero usage.
 * Only usage-driven accrual beyond the fixed total can breach.
 *
 * - Soft breach (postpaid-exception tenants only): a mid-cycle invoice
 *   is issued (E4). Prepaid tenants cannot accrue unpaid usage, so a
 *   soft breach cannot arise for them.
 * - Hard breach: operator review + recovery-ladder action. It NEVER
 *   pauses service by itself (Never Pause Policy, G13) — the only
 *   automated block in the whole system is the C2b prepaid quota-end
 *   pause, which is quota exhaustion, not a ceiling.
 *
 * Do not confuse these with the USAGE ceiling multiples (10×/50× of
 * included, CommercialConfig P6/P7, 2A): those cap usage counts per
 * meter; these cap money exposure. Both exist; they bind at different
 * points (the financial control binds first by design — a tenant at
 * the orders hard usage ceiling has already crossed the financial
 * soft ceiling several times over).
 */

/** Soft-ceiling floor / headroom above the fixed total (BDT). */
export const CEILING_SOFT_FLOOR_BDT = 2000;
/** Hard-ceiling floor / headroom above the fixed total (BDT). */
export const CEILING_HARD_FLOOR_BDT = 10000;
/** Soft ceiling = max(floor, this multiple × RunRate). */
export const CEILING_SOFT_MULTIPLE = 1;
/** Hard ceiling = max(floor, this multiple × RunRate). */
export const CEILING_HARD_MULTIPLE = 3;

export interface FinancialCeilings {
  /** Expected run rate for the period (BDT) the ceilings derive from. */
  runRateBdt: number;
  /** Contracted fixed total for the period (zero-usage total, BDT). */
  fixedTotalBdt: number;
  /** Soft ceiling (BDT): mid-cycle invoice trigger (postpaid only). */
  softBdt: number;
  /** Hard ceiling (BDT): operator-review trigger. Never a pause. */
  hardBdt: number;
}

export type CeilingState = 'ok' | 'soft' | 'hard';

function nonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number`);
  }
  return value;
}

/**
 * Financial ceilings for a meter from the tenant's run rate.
 * Throws on a negative/non-finite run rate — a ceiling computed from
 * a guessed number would silently misstate exposure.
 */
export function computeFinancialCeilings(
  runRateBdt: number,
  fixedTotalBdt = 0,
): FinancialCeilings {
  const runRate = nonNegativeFinite(runRateBdt, 'runRateBdt');
  const fixedTotal = nonNegativeFinite(fixedTotalBdt, 'fixedTotalBdt');
  return {
    runRateBdt: runRate,
    fixedTotalBdt: fixedTotal,
    softBdt: Math.max(
      CEILING_SOFT_FLOOR_BDT,
      CEILING_SOFT_MULTIPLE * runRate,
      fixedTotal + CEILING_SOFT_FLOOR_BDT,
    ),
    hardBdt: Math.max(
      CEILING_HARD_FLOOR_BDT,
      CEILING_HARD_MULTIPLE * runRate,
      fixedTotal + CEILING_HARD_FLOOR_BDT,
    ),
  };
}

/**
 * Where accrued exposure sits against the ceilings. 'soft' means the
 * soft ceiling is crossed but not the hard one; 'hard' means the hard
 * ceiling is crossed. Crossing either one NEVER pauses service — see
 * the module comment.
 */
export function checkFinancialCeiling(
  accruedBdt: number,
  ceilings: FinancialCeilings,
): CeilingState {
  const accrued = nonNegativeFinite(accruedBdt, 'accruedBdt');
  if (accrued >= ceilings.hardBdt) return 'hard';
  if (accrued >= ceilings.softBdt) return 'soft';
  return 'ok';
}
