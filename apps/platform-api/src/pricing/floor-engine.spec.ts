import {
  computeFloor,
  effectiveFloor,
  isThinHeadroom,
  netPrice,
  validateBaseFee,
  validateConfigParams,
  validateRate,
} from './floor-engine';

const CONFIG = {
  commercialConfigVersion: 1,
  rateCardVersion: 1,
  minimumMarginPct: 30,
  safetyBufferPct: 10,
};

describe('floor engine', () => {
  describe('computeFloor', () => {
    it('applies Floor_avg = unitCost ÷ (1−margin) × (1+buffer) at full precision', () => {
      // 100 ÷ 0.7 × 1.1 = 157.142857… — carried unrounded, never 157.14.
      const floor = computeFloor(100, 30, 10);
      expect(floor).toBeCloseTo(157.14285714285714, 10);
      expect(floor).not.toBe(157.14);
    });

    it('allows a 0% margin (floor = cost × (1+buffer))', () => {
      expect(computeFloor(100, 0, 10)).toBeCloseTo(110, 10);
    });

    it('blocks a negative margin and a margin ≥ 90%', () => {
      expect(() => computeFloor(100, -1, 10)).toThrow('margin must be in');
      expect(() => computeFloor(100, 90, 10)).toThrow('margin must be in');
      expect(() => computeFloor(100, 99, 10)).toThrow('margin must be in');
    });

    it('blocks a negative buffer', () => {
      expect(() => computeFloor(100, 30, -1)).toThrow('buffer must be');
    });
  });

  describe('effectiveFloor (average vs marginal)', () => {
    it('raises the floor to the SAT leg when the pool is amber and MC_sat exceeds the average', () => {
      const result = effectiveFloor({
        unitCostBdt: 100,
        mcSatBdt: 150,
        utilisationPct: 70,
        marginPct: 30,
        bufferPct: 10,
        bindingPool: 'pg-connections',
        utilisationBand: 'AMBER',
      });
      expect(result.floorLeg).toBe('SAT');
      expect(result.floorBdt).toBeCloseTo(235.71428571428572, 10);
      expect(result.bindingPool).toBe('pg-connections');
    });

    it('never lowers a floor: a marginal cost below the average is ignored', () => {
      const result = effectiveFloor({
        unitCostBdt: 100,
        mcSatBdt: 50,
        utilisationPct: 95,
        marginPct: 30,
        bufferPct: 10,
      });
      expect(result.floorLeg).toBe('AVG');
      expect(result.floorBdt).toBeCloseTo(157.14285714285714, 10);
    });

    it('ignores the SAT leg below amber utilisation, even when MC_sat is high', () => {
      const result = effectiveFloor({
        unitCostBdt: 100,
        mcSatBdt: 500,
        utilisationPct: 59,
        marginPct: 30,
        bufferPct: 10,
      });
      expect(result.floorLeg).toBe('AVG');
    });

    it('binds the SAT leg exactly at 60% utilisation', () => {
      const result = effectiveFloor({
        unitCostBdt: 100,
        mcSatBdt: 150,
        utilisationPct: 60,
        marginPct: 30,
        bufferPct: 10,
      });
      expect(result.floorLeg).toBe('SAT');
    });
  });

  describe('netPrice (VAT flag)', () => {
    it('converts an inclusive gross price to net', () => {
      expect(netPrice(115, 'INCLUSIVE', 15)).toBeCloseTo(100, 10);
    });

    it('leaves an exclusive price untouched', () => {
      expect(netPrice(100, 'EXCLUSIVE', 15)).toBe(100);
    });

    it('leaves an inclusive price untouched when no rate is set', () => {
      expect(netPrice(100, 'INCLUSIVE', null)).toBe(100);
    });
  });

  describe('validateRate', () => {
    it('passes above the floor and stamps the proof', () => {
      const proof = validateRate({
        ...CONFIG,
        unitCostBdt: 100,
        priceOrRateBdt: 200,
        validatedById: 'op-1',
      });
      expect(proof.result).toBe('PASS');
      expect(proof.floorBdt).toBeCloseTo(157.14285714285714, 10);
      expect(proof.floorLeg).toBe('AVG');
      expect(proof.headroomBdt).toBeCloseTo(42.85714285714286, 10);
      expect(proof.headroomPct).toBeCloseTo(27.27272727272727, 10);
      expect(proof.commercialConfigVersion).toBe(1);
      expect(proof.rateCardVersion).toBe(1);
      expect(proof.minimumMarginPct).toBe(30);
      expect(proof.safetyBufferPct).toBe(10);
      expect(proof.trueCostBdt).toBe(100);
      expect(proof.validatedById).toBe('op-1');
      expect(proof.validatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('fails below the floor', () => {
      const proof = validateRate({
        ...CONFIG,
        unitCostBdt: 100,
        priceOrRateBdt: 150,
      });
      expect(proof.result).toBe('FAIL');
      expect(proof.headroomBdt).toBeCloseTo(-7.14285714285714, 10);
    });

    it('records an override instead of hiding a below-floor price', () => {
      const proof = validateRate({
        ...CONFIG,
        unitCostBdt: 100,
        priceOrRateBdt: 150,
        override: true,
      });
      expect(proof.result).toBe('OVERRIDE');
      expect(proof.headroomBdt).toBeLessThan(0);
    });

    it('checks the NET price when VAT is inclusive', () => {
      // Gross 170 at 15% VAT = net 147.83 < floor 157.14 → FAIL, even
      // though the gross figure looks above the floor.
      const proof = validateRate({
        ...CONFIG,
        unitCostBdt: 100,
        priceOrRateBdt: 170,
        vatMode: 'INCLUSIVE',
        vatRatePct: 15,
      });
      expect(proof.result).toBe('FAIL');
      expect(proof.priceOrRateBdt).toBeCloseTo(147.82608695652175, 10);
    });

    it('flags thin headroom below 10%', () => {
      const thin = validateRate({
        ...CONFIG,
        unitCostBdt: 100,
        priceOrRateBdt: 165,
      });
      expect(thin.result).toBe('PASS');
      expect(thin.headroomPct).toBeLessThan(10);
      expect(isThinHeadroom(thin)).toBe(true);

      const comfortable = validateRate({
        ...CONFIG,
        unitCostBdt: 100,
        priceOrRateBdt: 200,
      });
      expect(isThinHeadroom(comfortable)).toBe(false);
    });
  });

  describe('validateBaseFee', () => {
    it('passes when the fee covers the included units at floor', () => {
      // 10 included × floor(50) = 10 × 78.57 = 785.71; fee 1000 covers it.
      const proof = validateBaseFee({
        ...CONFIG,
        baseFeeBdt: 1000,
        includedUnits: 10,
        unitCostBdt: 50,
      });
      expect(proof.result).toBe('PASS');
      expect(proof.floorBdt).toBeCloseTo(785.7142857142857, 10);
      expect(proof.trueCostBdt).toBe(500);
      expect(proof.floorLeg).toBe('AVG');
    });

    it('fails when the fee does not cover the included units at floor', () => {
      const proof = validateBaseFee({
        ...CONFIG,
        baseFeeBdt: 500,
        includedUnits: 10,
        unitCostBdt: 50,
      });
      expect(proof.result).toBe('FAIL');
    });
  });

  describe('validateConfigParams', () => {
    it('blocks a negative margin, a margin ≥ 90%, and a negative P4', () => {
      const { errors } = validateConfigParams({
        minimumMarginPct: -5,
        safetyBufferPct: 10,
        absoluteMarginFloorPct: -1,
      });
      expect(errors).toHaveLength(2);
      expect(errors.join(' ')).toMatch(/margin must be ≥ 0%/);
      expect(errors.join(' ')).toMatch(/absolute margin floor must be ≥ 0%/);
      expect(
        validateConfigParams({
          minimumMarginPct: 90,
          safetyBufferPct: 10,
          absoluteMarginFloorPct: 0,
        }).errors,
      ).toHaveLength(1);
    });

    it('warns above 70% margin without blocking', () => {
      const { errors, warnings } = validateConfigParams({
        minimumMarginPct: 75,
        safetyBufferPct: 10,
        absoluteMarginFloorPct: 0,
      });
      expect(errors).toHaveLength(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/above 70%/);
    });

    it('requires a 0% margin to be time-boxed within P9', () => {
      const from = new Date('2026-12-01T00:00:00+06:00');
      expect(
        validateConfigParams({
          minimumMarginPct: 0,
          safetyBufferPct: 10,
          absoluteMarginFloorPct: 0,
          effectiveFrom: from,
          effectiveTo: null,
          overrideDefaultExpiryDays: 90,
        }).errors,
      ).toHaveLength(1);
      // 120 days exceeds the 90-day P9 default.
      expect(
        validateConfigParams({
          minimumMarginPct: 0,
          safetyBufferPct: 10,
          absoluteMarginFloorPct: 0,
          effectiveFrom: from,
          effectiveTo: new Date('2027-03-31T00:00:00+06:00'),
          overrideDefaultExpiryDays: 90,
        }).errors,
      ).toHaveLength(1);
      // 30 days is inside P9.
      expect(
        validateConfigParams({
          minimumMarginPct: 0,
          safetyBufferPct: 10,
          absoluteMarginFloorPct: 0,
          effectiveFrom: from,
          effectiveTo: new Date('2026-12-31T00:00:00+06:00'),
          overrideDefaultExpiryDays: 90,
        }).errors,
      ).toHaveLength(0);
    });
  });
});
