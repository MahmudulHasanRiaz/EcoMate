import { describe, expect, it } from 'vitest';
import type { PlanChangeRequest } from '../types';
import {
  canDecidePlanChangeRequest,
  EFFECTIVE_AT_LABELS,
  isValidRejectionReason,
  planChangeSummary,
  PLAN_CHANGE_REQUEST_STATUSES,
  requestedAddOnsSummary,
} from './plan-change-requests';

const price = (value: number, currency: string) =>
  `${currency} ${value.toFixed(0)}`;

function makeRequest(
  overrides: Partial<PlanChangeRequest> = {},
): PlanChangeRequest {
  return {
    id: 'req-1',
    tenantId: 'tenant-1',
    targetPlanId: 'plan-2',
    targetPlanVersionId: 'version-2',
    targetPlanName: 'Growth',
    status: 'PENDING',
    note: null,
    rejectionReason: null,
    requestedBy: null,
    createdAt: '2026-11-19T08:00:00.000Z',
    decidedAt: null,
    tenant: {
      id: 'tenant-1',
      name: 'My Store',
      slug: 'mystore',
      currentPlanName: 'Starter',
    },
    ...overrides,
  };
}

describe('plan-change-requests lib', () => {
  it('lists the three request statuses', () => {
    expect(PLAN_CHANGE_REQUEST_STATUSES).toEqual([
      'PENDING',
      'APPLIED',
      'REJECTED',
    ]);
  });

  it('labels both effectiveAt options', () => {
    expect(EFFECTIVE_AT_LABELS.immediate).toMatch(/Immediately/);
    expect(EFFECTIVE_AT_LABELS.next_period).toMatch(/Next period/);
  });

  it('lets only SUPERADMIN and BILLING decide requests', () => {
    expect(canDecidePlanChangeRequest('SUPERADMIN')).toBe(true);
    expect(canDecidePlanChangeRequest('BILLING')).toBe(true);
    expect(canDecidePlanChangeRequest('SUPPORT')).toBe(false);
    expect(canDecidePlanChangeRequest('READONLY')).toBe(false);
    expect(canDecidePlanChangeRequest(undefined)).toBe(false);
    expect(canDecidePlanChangeRequest(null)).toBe(false);
  });

  it('summarises the change as current → target', () => {
    expect(planChangeSummary(makeRequest())).toBe('Starter → Growth');
  });

  it('summarises a tenant with no plan as "No plan → target"', () => {
    const request = makeRequest({
      tenant: {
        id: 'tenant-1',
        name: 'My Store',
        slug: 'mystore',
        currentPlanName: null,
      },
    });
    expect(planChangeSummary(request)).toBe('No plan → Growth');
  });

  it('summarises the add-on choice: none made, keep none, or the kept list', () => {
    expect(
      requestedAddOnsSummary(makeRequest({ requestedAddOnIds: null }), price),
    ).toBe('No add-on choice');
    expect(
      requestedAddOnsSummary(makeRequest({ requestedAddOnIds: [] }), price),
    ).toBe('Keep none');
    expect(
      requestedAddOnsSummary(
        makeRequest({
          requestedAddOnIds: ['a1', 'a2'],
          requestedAddOns: [
            { id: 'a1', name: 'EcoMate Website', price: 999, currency: 'BDT' },
            { id: 'a2', name: 'POS', price: 499, currency: 'BDT' },
          ],
        }),
        price,
      ),
    ).toBe('EcoMate Website (BDT 999), POS (BDT 499)');
  });

  it('falls back to a count when the kept add-ons did not resolve', () => {
    expect(
      requestedAddOnsSummary(
        makeRequest({ requestedAddOnIds: ['a1'], requestedAddOns: [] }),
        price,
      ),
    ).toBe('1 add-on');
  });

  it('requires a rejection reason of at least 3 characters', () => {
    expect(isValidRejectionReason('Too soon')).toBe(true);
    expect(isValidRejectionReason('  No  ')).toBe(false);
    expect(isValidRejectionReason('')).toBe(false);
    expect(isValidRejectionReason('   ')).toBe(false);
  });
});
