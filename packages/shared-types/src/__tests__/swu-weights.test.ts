import { describe, expect, it } from 'vitest';
import {
  EMPTY_SWU_COUNTERS,
  SWU_WEIGHTS,
  SWU_WEIGHTS_VERSION,
  computeSwu,
} from '../swu-weights';

describe('SWU weights (add. 1 §1.5.1)', () => {
  it('carries the ASSUMPTION worked-example weights, version-tagged', () => {
    expect(SWU_WEIGHTS).toEqual({
      wBase: 0.5,
      wHeavy: 0.25,
      wMedium: 0.11,
      wLight: 0.06,
      wApi: 0.28,
      wEnum: 1.5,
    });
    expect(SWU_WEIGHTS_VERSION).toMatch(/^assumption-/);
  });

  it('computes the add. 1 §1.5.3 Tenant A/B baseline: 268,500 SWU', () => {
    // 300,000 renders, 150,000 browser API calls, heavy 180,000,
    // medium 90,000, light 360,000 — the ASSUMPTION fleet mix.
    const swu = computeSwu({
      renders: 300_000,
      missHeavy: 180_000,
      missMedium: 90_000,
      missLight: 360_000,
      apiCalls: 150_000,
      enumUnits: 0,
    });
    expect(swu).toBe(268_500);
  });

  it('charges a reviews-only PDP its floor (base + 1 light), not a full unit', () => {
    // Add. 1 §1.7.2: PDP with only the reviews miss — the binary model
    // charged 1.00 (+79% overcharge); the tier model charges 0.56.
    expect(computeSwu({ ...EMPTY_SWU_COUNTERS, renders: 1, missLight: 1 })).toBe(0.56);
  });

  it('charges a fully-cold home page more than a 1-miss render', () => {
    // Add. 1 §1.7.2: fully-cold home (3 heavy + 1 medium + 4 light)
    // = 1.59 at unrounded weights, 1.60 at the stored 2dp weights;
    // a 1-heavy-miss home = 0.75. The binary model charged both 1.00
    // — regressive in both directions.
    const cold = computeSwu({
      ...EMPTY_SWU_COUNTERS,
      renders: 1,
      missHeavy: 3,
      missMedium: 1,
      missLight: 4,
    });
    const oneMiss = computeSwu({
      ...EMPTY_SWU_COUNTERS,
      renders: 1,
      missHeavy: 1,
    });
    expect(cold).toBe(1.6);
    expect(oneMiss).toBe(0.75);
    expect(cold).toBeGreaterThan(oneMiss);
  });

  it('counts enumeration at 1.50 per 100 products', () => {
    expect(
      computeSwu({ ...EMPTY_SWU_COUNTERS, enumUnits: 10 }),
    ).toBe(15);
  });

  it('is additive across counters (no per-render joining needed)', () => {
    const a = computeSwu({ ...EMPTY_SWU_COUNTERS, renders: 10, missHeavy: 4 });
    const b = computeSwu({ ...EMPTY_SWU_COUNTERS, renders: 5, missLight: 3 });
    const together = computeSwu({
      ...EMPTY_SWU_COUNTERS,
      renders: 15,
      missHeavy: 4,
      missLight: 3,
    });
    expect(a + b).toBe(together);
  });
});
