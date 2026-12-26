import { describe, expect, it } from 'vitest';
import {
  archiveBlockReason,
  isArchivedOrTestPlan,
  isSignupDefaultPlan,
  planCardAction,
  signupDefaultBlockReason,
} from './plan-guards';
import type { Plan, PlanVersion } from '../types';

function version(patch: Partial<PlanVersion>): PlanVersion {
  return {
    id: 'v1',
    version: 1,
    price: 0,
    currency: 'BDT',
    features: [],
    isDefault: false,
    ...patch,
  } as PlanVersion;
}
function plan(patch: Partial<Plan>): Plan {
  const v = version({});
  return {
    id: 'p1',
    slug: 'trial',
    name: 'Trial',
    isActive: true,
    isPublic: true,
    isFree: true,
    versions: [v],
    currentVersion: v,
    ...patch,
  } as Plan;
}

describe('plan guards', () => {
  it('blocks archiving the signup-default plan', () => {
    const trial = plan({ versions: [version({ isDefault: true })] });
    expect(isSignupDefaultPlan(trial)).toBe(true);
    expect(archiveBlockReason(trial)).toMatch(/signup-default/i);
    expect(archiveBlockReason(plan({}))).toBeNull();
  });

  it('archived plans offer Restore, active plans Archive', () => {
    const archived = plan({ isActive: false });
    expect(planCardAction(archived)).toBe('restore');
    expect(planCardAction(plan({}))).toBe('archive');
    expect(archiveBlockReason(archived)).toMatch(/already archived/i);
    expect(isArchivedOrTestPlan(archived)).toBe(true);
  });

  it('inactive or archived versions cannot become signup default', () => {
    expect(
      signupDefaultBlockReason(plan({ isActive: false }), version({})),
    ).toMatch(/activate/i);
    expect(
      signupDefaultBlockReason(
        plan({}),
        version({ archivedAt: '2026-12-01T00:00:00Z' }),
      ),
    ).toMatch(/archived/i);
    expect(signupDefaultBlockReason(plan({}), version({}))).toBeNull();
  });
});
