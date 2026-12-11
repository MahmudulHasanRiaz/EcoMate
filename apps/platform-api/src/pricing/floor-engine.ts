/**
 * Floor / margin engine — pricing core (2A, v2 §9.3 + add.1 V2-S3 +
 * add.2 §4.1.4). Pure functions; no Prisma, no Nest.
 *
 * Floor formula:
 *   Floor_avg = unitCost ÷ (1 − margin) × (1 + buffer)
 *   Floor_sat = MC_sat ÷ (1 − margin) × (1 + buffer)   (marginal)
 *   EffectiveFloor = max(Floor_avg, Floor_sat)
 *
 * The marginal leg applies only when the binding pool is in amber
 * (utilisation ≥ 60%). Marginal may RAISE a floor, never lower one —
 * `effectiveFloor` takes the max, so a marginal cost below the average
 * is ignored, not applied.
 *
 * Rates are carried at FULL precision internally and rounded only for
 * display (V2-C8): nothing in this file rounds.
 *
 * Money is plain `number` (BDT) here. The service layer converts Prisma
 * Decimals with `.toNumber()` at the boundary. Percentages are numbers
 * like 30 for 30% (NOT the 0–1 fraction form).
 */

/** Utilisation at/above which the marginal leg binds (amber band). */
export const MARGINAL_AMBER_UTILISATION_PCT = 60;

/** Headroom below this is THIN_HEADROOM in the cascade report (§4.5.5). */
export const THIN_HEADROOM_PCT = 10;

/** Validation bounds (§4.6): margin ≥ 90% blocked, warn above 70%. */
export const MAX_MARGIN_PCT = 90;
export const WARN_MARGIN_PCT = 70;

export type FloorLeg = 'AVG' | 'SAT';
export type FloorResult = 'PASS' | 'FAIL' | 'OVERRIDE';
export type VatMode = 'INCLUSIVE' | 'EXCLUSIVE';

export interface FloorConfigInput {
  commercialConfigVersion: number;
  rateCardVersion: number;
  /** P1 — minimum margin, percent (30 = 30%). */
  minimumMarginPct: number;
  /** P2 — safety buffer, percent (10 = 10%). */
  safetyBufferPct: number;
}

export interface FloorProof {
  commercialConfigVersion: number;
  rateCardVersion: number;
  minimumMarginPct: number;
  safetyBufferPct: number;
  /** The true unit cost the floor was computed from (BDT). */
  trueCostBdt: number;
  floorBdt: number;
  floorLeg: FloorLeg;
  bindingPool?: string | null;
  bindingBand?: string | null;
  /** The price/rate being checked, NET of VAT (see netPrice). */
  priceOrRateBdt: number;
  headroomBdt: number;
  /**
   * headroom as % of the FLOOR (§4.5.5: the report's thin-headroom
   * threshold is "headroom < 10% of floor"). 100 / −100 when the floor
   * is 0.
   */
  headroomPct: number;
  result: FloorResult;
  validatedAt: string;
  validatedById?: string;
}

/** Net-of-VAT price (G3). INCLUSIVE + a rate → gross ÷ (1 + rate); anything else is already net. */
export function netPrice(
  grossBdt: number,
  vatMode: VatMode,
  vatRatePct?: number | null,
): number {
  if (vatMode === 'INCLUSIVE' && vatRatePct != null) {
    if (vatRatePct < 0) {
      throw new Error(`VAT rate must be ≥ 0, got ${vatRatePct}`);
    }
    return grossBdt / (1 + vatRatePct / 100);
  }
  return grossBdt;
}

/** Average-cost floor: unitCost ÷ (1 − margin) × (1 + buffer). */
export function computeFloor(
  unitCostBdt: number,
  marginPct: number,
  bufferPct: number,
): number {
  assertMarginBuffer(marginPct, bufferPct);
  if (unitCostBdt < 0) {
    throw new Error(`unit cost must be ≥ 0, got ${unitCostBdt}`);
  }
  return (unitCostBdt / (1 - marginPct / 100)) * (1 + bufferPct / 100);
}

/** Marginal-cost floor, same formula applied to the saturated marginal cost. */
export function computeMarginalFloor(
  mcSatBdt: number,
  marginPct: number,
  bufferPct: number,
): number {
  return computeFloor(mcSatBdt, marginPct, bufferPct);
}

export interface EffectiveFloorInput {
  unitCostBdt: number;
  /** Saturated marginal cost (MC_sat). Absent = no marginal leg. */
  mcSatBdt?: number | null;
  /** Binding-pool utilisation, percent. The SAT leg binds at ≥ 60%. */
  utilisationPct?: number | null;
  marginPct: number;
  bufferPct: number;
  bindingPool?: string | null;
  utilisationBand?: string | null;
}

export interface EffectiveFloor {
  floorBdt: number;
  floorLeg: FloorLeg;
  bindingPool?: string | null;
  bindingBand?: string | null;
}

/**
 * Effective floor = max(average floor, saturated marginal floor).
 * The SAT leg binds only when utilisation is at/above amber (60%) AND
 * a marginal cost is present AND it actually exceeds the average floor.
 * A marginal cost below the average never lowers the floor.
 */
export function effectiveFloor(input: EffectiveFloorInput): EffectiveFloor {
  const avg = computeFloor(
    input.unitCostBdt,
    input.marginPct,
    input.bufferPct,
  );
  const utilisation = input.utilisationPct ?? 0;
  if (
    input.mcSatBdt != null &&
    utilisation >= MARGINAL_AMBER_UTILISATION_PCT
  ) {
    const sat = computeMarginalFloor(
      input.mcSatBdt,
      input.marginPct,
      input.bufferPct,
    );
    if (sat > avg) {
      return {
        floorBdt: sat,
        floorLeg: 'SAT',
        bindingPool: input.bindingPool,
        bindingBand: input.utilisationBand,
      };
    }
  }
  return { floorBdt: avg, floorLeg: 'AVG' };
}

export interface ValidateRateInput extends FloorConfigInput {
  unitCostBdt: number;
  mcSatBdt?: number | null;
  utilisationPct?: number | null;
  bindingPool?: string | null;
  utilisationBand?: string | null;
  /** The price/rate being checked (gross; converted to net below). */
  priceOrRateBdt: number;
  vatMode?: VatMode;
  vatRatePct?: number | null;
  validatedById?: string;
  /** An explicit operator override: recorded, never hidden. */
  override?: boolean;
}

/**
 * Validate one price/rate against its floor. Returns the floor proof
 * (§4.1.4): config + rate-card versions, the P1/P2 values used, true
 * cost, floor + leg, price (net), headroom, result, timestamp, actor.
 * A FAIL here is a fact, not an exception — the caller (cascade,
 * console) decides what a FAIL blocks.
 */
export function validateRate(input: ValidateRateInput): FloorProof {
  const net = netPrice(
    input.priceOrRateBdt,
    input.vatMode ?? 'EXCLUSIVE',
    input.vatRatePct,
  );
  const { floorBdt, floorLeg, bindingPool, bindingBand } = effectiveFloor({
    unitCostBdt: input.unitCostBdt,
    mcSatBdt: input.mcSatBdt,
    utilisationPct: input.utilisationPct,
    marginPct: input.minimumMarginPct,
    bufferPct: input.safetyBufferPct,
    bindingPool: input.bindingPool,
    utilisationBand: input.utilisationBand,
  });
  const headroomBdt = net - floorBdt;
  const headroomPct =
    floorBdt > 0
      ? (headroomBdt / floorBdt) * 100
      : headroomBdt >= 0
        ? 100
        : -100;
  return {
    commercialConfigVersion: input.commercialConfigVersion,
    rateCardVersion: input.rateCardVersion,
    minimumMarginPct: input.minimumMarginPct,
    safetyBufferPct: input.safetyBufferPct,
    trueCostBdt: input.unitCostBdt,
    floorBdt,
    floorLeg,
    bindingPool,
    bindingBand,
    priceOrRateBdt: net,
    headroomBdt,
    headroomPct,
    result: input.override
      ? 'OVERRIDE'
      : headroomBdt >= 0
        ? 'PASS'
        : 'FAIL',
    validatedAt: new Date().toISOString(),
    validatedById: input.validatedById,
  };
}

export interface ValidateBaseFeeInput extends FloorConfigInput {
  baseFeeBdt: number;
  /** Units included in the base fee (e.g. orders included per month). */
  includedUnits: number;
  unitCostBdt: number;
  validatedById?: string;
  override?: boolean;
}

/**
 * Validate a plan base fee against the cost of its included units:
 * required = included × Floor_avg(unitCost). The base fee must cover
 * the included units at floor — otherwise the plan sells below cost
 * from the first unit. (The marginal leg does not apply to a base fee:
 * it prices the *rate*, not the bundle.)
 */
export function validateBaseFee(input: ValidateBaseFeeInput): FloorProof {
  const floorPerUnit = computeFloor(
    input.unitCostBdt,
    input.minimumMarginPct,
    input.safetyBufferPct,
  );
  const required = input.includedUnits * floorPerUnit;
  const headroomBdt = input.baseFeeBdt - required;
  const headroomPct =
    required > 0
      ? (headroomBdt / required) * 100
      : headroomBdt >= 0
        ? 100
        : -100;
  return {
    commercialConfigVersion: input.commercialConfigVersion,
    rateCardVersion: input.rateCardVersion,
    minimumMarginPct: input.minimumMarginPct,
    safetyBufferPct: input.safetyBufferPct,
    trueCostBdt: input.includedUnits * input.unitCostBdt,
    floorBdt: required,
    floorLeg: 'AVG',
    priceOrRateBdt: input.baseFeeBdt,
    headroomBdt,
    headroomPct,
    result: input.override
      ? 'OVERRIDE'
      : headroomBdt >= 0
        ? 'PASS'
        : 'FAIL',
    validatedAt: new Date().toISOString(),
    validatedById: input.validatedById,
  };
}

/** True when the proof's headroom is positive but thin (< 10%). */
export function isThinHeadroom(proof: FloorProof): boolean {
  return proof.result === 'PASS' && proof.headroomPct < THIN_HEADROOM_PCT;
}

export interface ConfigParamCheck {
  errors: string[];
  warnings: string[];
}

/**
 * Validate the P1/P2/P4 parameter values of a proposed config
 * (§4.6 bounds — these are validation bounds, not pricing parameters):
 * margin negative blocked outright; margin ≥ 90% blocked; warn above
 * 70%; P4 (absolute margin floor) must itself be ≥ 0%. A 0% margin is
 * allowed but MUST be time-boxed: it needs an expiry, and the expiry
 * must be within P9 (overrideDefaultExpiryDays) of the effective date.
 */
export function validateConfigParams(input: {
  minimumMarginPct: number;
  safetyBufferPct: number;
  absoluteMarginFloorPct: number;
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  overrideDefaultExpiryDays?: number;
}): ConfigParamCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (input.minimumMarginPct < 0) {
    errors.push(
      `minimum margin must be ≥ 0%, got ${input.minimumMarginPct}%`,
    );
  }
  if (input.minimumMarginPct >= MAX_MARGIN_PCT) {
    errors.push(
      `minimum margin must be < ${MAX_MARGIN_PCT}%, got ${input.minimumMarginPct}%`,
    );
  }
  if (input.minimumMarginPct > WARN_MARGIN_PCT) {
    warnings.push(
      `minimum margin ${input.minimumMarginPct}% is above ${WARN_MARGIN_PCT}% — verify this is intentional`,
    );
  }
  if (input.safetyBufferPct < 0) {
    errors.push(`safety buffer must be ≥ 0%, got ${input.safetyBufferPct}%`);
  }
  if (input.absoluteMarginFloorPct < 0) {
    errors.push(
      `absolute margin floor must be ≥ 0%, got ${input.absoluteMarginFloorPct}%`,
    );
  }
  if (input.minimumMarginPct === 0) {
    if (!input.effectiveTo) {
      errors.push('a 0% margin must be time-boxed with an expiry (effectiveTo)');
    } else if (input.effectiveFrom && input.overrideDefaultExpiryDays != null) {
      const maxMs =
        input.overrideDefaultExpiryDays * 86_400_000;
      if (
        input.effectiveTo.getTime() - input.effectiveFrom.getTime() >
        maxMs
      ) {
        errors.push(
          `a 0% margin may last at most ${input.overrideDefaultExpiryDays} days (P9)`,
        );
      }
    }
  }
  return { errors, warnings };
}

function assertMarginBuffer(marginPct: number, bufferPct: number): void {
  if (marginPct < 0 || marginPct >= MAX_MARGIN_PCT) {
    throw new Error(
      `margin must be in [0, ${MAX_MARGIN_PCT}), got ${marginPct}`,
    );
  }
  if (bufferPct < 0) {
    throw new Error(`buffer must be ≥ 0, got ${bufferPct}`);
  }
}
