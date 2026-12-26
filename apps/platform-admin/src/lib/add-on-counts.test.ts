import { describe, expect, it } from 'vitest';
import { addOnCounts, addOnCountsLabel } from './add-on-counts';
import type { SubscriptionAddOn } from '../types';

const NOW = Date.parse('2026-12-27T00:00:00Z');
function row(patch: Partial<SubscriptionAddOn>): SubscriptionAddOn {
  return {
    id: Math.random().toString(36),
    subscriptionId: 's1',
    addOnId: 'a1',
    startedAt: '2026-12-01T00:00:00Z',
    ...patch,
  } as SubscriptionAddOn;
}

describe('addOnCounts', () => {
  it('labels billed/trial/ended so every surface agrees', () => {
    const rows = [
      ...Array.from({ length: 6 }, () => row({})),
      ...Array.from({ length: 16 }, () =>
        row({ trialGranted: true, confirmedAt: null }),
      ),
      ...Array.from({ length: 2 }, () =>
        row({ endedAt: '2026-12-20T00:00:00Z' }),
      ),
    ];
    const counts = addOnCounts(rows, NOW);
    expect(counts).toEqual({
      live: 22,
      billed: 6,
      trial: 16,
      ended: 2,
      total: 24,
    });
    expect(addOnCountsLabel(counts)).toBe('6 billed · 16 trial · 2 ended');
  });

  it('confirmed trial rows bill; future-ended rows are live', () => {
    const counts = addOnCounts(
      [
        row({ trialGranted: true, confirmedAt: '2026-12-10T00:00:00Z' }),
        row({ endedAt: '2027-01-19T00:00:00Z' }),
      ],
      NOW,
    );
    expect(counts).toEqual({ live: 2, billed: 2, trial: 0, ended: 0, total: 2 });
    expect(addOnCountsLabel(counts)).toBe('2 billed');
    expect(addOnCountsLabel(addOnCounts([], NOW))).toBe('');
  });
});
