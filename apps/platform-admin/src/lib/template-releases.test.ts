import { describe, expect, it } from 'vitest';
import { canPublish } from './template-releases';

const release = { budgetCapsKiBGzip: { deltaJs: 15, deltaCss: 10 } };

describe('canPublish (budget gate: no report, no button)', () => {
  it('requires a budget report reference', () => {
    expect(canPublish(release, {
      budgetReportRef: '', deltaJsKiBGzip: '0.64', deltaCssKiBGzip: '0.43',
    })).toBe(false);
    expect(canPublish(release, {
      budgetReportRef: 'ci run 123', deltaJsKiBGzip: '0.64', deltaCssKiBGzip: '0.43',
    })).toBe(true);
  });
  it('blocks over-cap and non-numeric deltas', () => {
    const base = { budgetReportRef: 'ci run 123' };
    expect(canPublish(release, { ...base, deltaJsKiBGzip: '15.01', deltaCssKiBGzip: '0' }))
      .toBe(false);
    expect(canPublish(release, { ...base, deltaJsKiBGzip: '0', deltaCssKiBGzip: '10.01' }))
      .toBe(false);
    expect(canPublish(release, { ...base, deltaJsKiBGzip: '', deltaCssKiBGzip: '0' }))
      .toBe(false);
    expect(canPublish(release, { ...base, deltaJsKiBGzip: 'x', deltaCssKiBGzip: '0' }))
      .toBe(false);
    expect(canPublish(release, { ...base, deltaJsKiBGzip: '15', deltaCssKiBGzip: '10' }))
      .toBe(true);
  });
});
