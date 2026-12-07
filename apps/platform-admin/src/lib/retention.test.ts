import { describe, expect, it } from 'vitest';
import {
  effectiveMediaRetentionDays,
  parseMediaRetentionInput,
  parsePlatformRetentionInput,
} from './retention';

describe('media retention input rules (Slice 3)', () => {
  it('parses an empty override as inherit (null)', () => {
    expect(parseMediaRetentionInput('')).toEqual({ ok: true, days: null });
    expect(parseMediaRetentionInput('   ')).toEqual({ ok: true, days: null });
  });

  it('accepts extensions in [30, 3650] and rejects anything below 30', () => {
    expect(parseMediaRetentionInput('30')).toEqual({ ok: true, days: 30 });
    expect(parseMediaRetentionInput('3650')).toEqual({ ok: true, days: 3650 });
    expect(parseMediaRetentionInput('7')).toEqual({
      ok: false,
      error: 'Enter a number between 30 and 3650 days.',
    });
    expect(parseMediaRetentionInput('3651')).toEqual({
      ok: false,
      error: 'Enter a number between 30 and 3650 days.',
    });
    expect(parseMediaRetentionInput('90.5')).toEqual({
      ok: false,
      error: 'Enter a whole number of days.',
    });
    expect(parseMediaRetentionInput('abc')).toEqual({
      ok: false,
      error: 'Enter a whole number of days.',
    });
  });

  it('parses platform months in [1, 120]', () => {
    expect(parsePlatformRetentionInput('12')).toEqual({ ok: true, months: 12 });
    expect(parsePlatformRetentionInput('0')).toEqual({
      ok: false,
      error: 'Enter a number between 1 and 120 months.',
    });
    expect(parsePlatformRetentionInput('121')).toEqual({
      ok: false,
      error: 'Enter a number between 1 and 120 months.',
    });
    expect(parsePlatformRetentionInput('')).toEqual({
      ok: false,
      error: 'Enter a whole number of months.',
    });
  });

  it('resolves effective retention override > plan > default', () => {
    expect(
      effectiveMediaRetentionDays({ tenantOverrideDays: 180, planDays: 90 }),
    ).toEqual({ days: 180, source: 'tenant-override' });
    expect(effectiveMediaRetentionDays({ planDays: 90 })).toEqual({
      days: 90,
      source: 'plan',
    });
    expect(effectiveMediaRetentionDays({})).toEqual({
      days: 30,
      source: 'default',
    });
    expect(
      effectiveMediaRetentionDays({ tenantOverrideDays: 7, planDays: 90 }),
    ).toEqual({ days: 90, source: 'plan' });
  });
});
