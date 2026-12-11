import {
  DEFAULT_MEDIA_RETENTION_DAYS,
  DEFAULT_PLATFORM_MEDIA_RETENTION_MONTHS,
  mediaRetentionCutoff,
  parseMediaRetentionDays,
  parsePlanMediaRetentionDays,
  parsePlatformMediaRetentionMonths,
  platformMediaCutoff,
  resolveMediaRetentionDays,
} from './retention';

describe('media retention resolution (Slice 3)', () => {
  describe('resolveMediaRetentionDays — tenant override > plan > default 30d', () => {
    it('defaults to 30 days with no override and no plan value', () => {
      expect(resolveMediaRetentionDays({})).toEqual({
        days: 30,
        source: 'default',
        tenantOverrideDays: null,
        planDays: null,
      });
      expect(resolveMediaRetentionDays({ planLimits: {} })).toEqual({
        days: 30,
        source: 'default',
        tenantOverrideDays: null,
        planDays: null,
      });
    });

    it('uses the plan limits.mediaRetentionDays when no override exists', () => {
      expect(
        resolveMediaRetentionDays({ planLimits: { mediaRetentionDays: 90 } }),
      ).toEqual({
        days: 90,
        source: 'plan',
        tenantOverrideDays: null,
        planDays: 90,
      });
    });

    it('prefers the tenant override over the plan value', () => {
      expect(
        resolveMediaRetentionDays({
          tenantOverrideDays: 180,
          planLimits: { mediaRetentionDays: 90 },
        }),
      ).toEqual({
        days: 180,
        source: 'tenant-override',
        tenantOverrideDays: 180,
        planDays: 90,
      });
    });

    it('ignores an override below 30 days and falls through to the plan', () => {
      expect(
        resolveMediaRetentionDays({
          tenantOverrideDays: 7,
          planLimits: { mediaRetentionDays: 90 },
        }),
      ).toEqual({
        days: 90,
        source: 'plan',
        tenantOverrideDays: null,
        planDays: 90,
      });
    });

    it('ignores invalid plan values and falls back to the 30-day default', () => {
      for (const limits of [
        { mediaRetentionDays: 7 },
        { mediaRetentionDays: 4000 },
        { mediaRetentionDays: 45.5 },
        { mediaRetentionDays: '90' },
        { mediaRetentionDays: null },
      ]) {
        expect(resolveMediaRetentionDays({ planLimits: limits }).days).toBe(
          DEFAULT_MEDIA_RETENTION_DAYS,
        );
      }
    });
  });

  describe('parseMediaRetentionDays', () => {
    it('accepts integers in [30, 3650] only', () => {
      expect(parseMediaRetentionDays(30)).toBe(30);
      expect(parseMediaRetentionDays(3650)).toBe(3650);
      expect(parseMediaRetentionDays(29)).toBeNull();
      expect(parseMediaRetentionDays(3651)).toBeNull();
      expect(parseMediaRetentionDays(90.5)).toBeNull();
      expect(parseMediaRetentionDays('90')).toBeNull();
      expect(parseMediaRetentionDays(null)).toBeNull();
      expect(parseMediaRetentionDays(undefined)).toBeNull();
    });
  });

  describe('parsePlanMediaRetentionDays', () => {
    it('reads limits.mediaRetentionDays and rejects non-objects', () => {
      expect(parsePlanMediaRetentionDays({ mediaRetentionDays: 60 })).toBe(60);
      expect(parsePlanMediaRetentionDays(null)).toBeNull();
      expect(parsePlanMediaRetentionDays('90')).toBeNull();
      expect(parsePlanMediaRetentionDays([90])).toBeNull();
    });
  });

  describe('cutoffs', () => {
    it('mediaRetentionCutoff is exactly N days before now', () => {
      const now = new Date('2026-12-07T00:00:00.000Z');
      expect(mediaRetentionCutoff(30, now).toISOString()).toBe(
        '2026-11-07T00:00:00.000Z',
      );
    });

    it('platformMediaCutoff subtracts calendar months', () => {
      const now = new Date('2026-12-07T00:00:00.000Z');
      expect(
        platformMediaCutoff(DEFAULT_PLATFORM_MEDIA_RETENTION_MONTHS, now).toISOString(),
      ).toBe('2025-12-07T00:00:00.000Z');
      expect(platformMediaCutoff(1, now).toISOString()).toBe(
        '2026-11-07T00:00:00.000Z',
      );
    });
  });

  describe('parsePlatformMediaRetentionMonths', () => {
    it('accepts integers in [1, 120] only', () => {
      expect(parsePlatformMediaRetentionMonths(1)).toBe(1);
      expect(parsePlatformMediaRetentionMonths(12)).toBe(12);
      expect(parsePlatformMediaRetentionMonths(120)).toBe(120);
      expect(parsePlatformMediaRetentionMonths(0)).toBeNull();
      expect(parsePlatformMediaRetentionMonths(121)).toBeNull();
      expect(parsePlatformMediaRetentionMonths(1.5)).toBeNull();
      expect(parsePlatformMediaRetentionMonths('12')).toBeNull();
    });
  });
});
