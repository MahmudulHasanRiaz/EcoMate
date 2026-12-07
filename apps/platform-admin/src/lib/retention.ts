/**
 * Media retention input rules (Slice 3).
 *
 * Tenant media (inbox attachments) is kept 30 days by default. A
 * per-tenant override or a plan `limits.mediaRetentionDays` may only
 * EXTEND retention (30–3650 days); the console validates the same
 * range the platform API enforces, so an out-of-range value is a
 * visible error, never a silent clamp. Empty = inherit (plan, else 30d).
 * Platform-owned media retention is configured in whole months
 * (1–120, default 12) under Settings → Retention.
 */

export const MEDIA_RETENTION_MIN_DAYS = 30;
export const MEDIA_RETENTION_MAX_DAYS = 3650;
export const MEDIA_RETENTION_DEFAULT_DAYS = 30;

export const PLATFORM_MEDIA_RETENTION_MIN_MONTHS = 1;
export const PLATFORM_MEDIA_RETENTION_MAX_MONTHS = 120;
export const PLATFORM_MEDIA_RETENTION_DEFAULT_MONTHS = 12;

export type MediaRetentionParse =
  | { ok: true; days: number | null }
  | { ok: false; error: string };

/** Empty string = inherit (null). Otherwise an integer in [30, 3650]. */
export function parseMediaRetentionInput(
  value: string,
): MediaRetentionParse {
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, days: null };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: 'Enter a whole number of days.' };
  }
  const days = Number(trimmed);
  if (days < MEDIA_RETENTION_MIN_DAYS || days > MEDIA_RETENTION_MAX_DAYS) {
    return {
      ok: false,
      error: `Enter a number between ${MEDIA_RETENTION_MIN_DAYS} and ${MEDIA_RETENTION_MAX_DAYS} days.`,
    };
  }
  return { ok: true, days };
}

export type PlatformRetentionParse =
  | { ok: true; months: number }
  | { ok: false; error: string };

export function parsePlatformRetentionInput(
  value: string,
): PlatformRetentionParse {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: 'Enter a whole number of months.' };
  }
  const months = Number(trimmed);
  if (
    months < PLATFORM_MEDIA_RETENTION_MIN_MONTHS ||
    months > PLATFORM_MEDIA_RETENTION_MAX_MONTHS
  ) {
    return {
      ok: false,
      error: `Enter a number between ${PLATFORM_MEDIA_RETENTION_MIN_MONTHS} and ${PLATFORM_MEDIA_RETENTION_MAX_MONTHS} months.`,
    };
  }
  return { ok: true, months };
}

/** Effective retention for display: override > plan > 30-day default. */
export function effectiveMediaRetentionDays(input: {
  tenantOverrideDays?: number | null;
  planDays?: number | null;
}): { days: number; source: 'tenant-override' | 'plan' | 'default' } {
  if (
    typeof input.tenantOverrideDays === 'number' &&
    Number.isInteger(input.tenantOverrideDays) &&
    input.tenantOverrideDays >= MEDIA_RETENTION_MIN_DAYS &&
    input.tenantOverrideDays <= MEDIA_RETENTION_MAX_DAYS
  ) {
    return { days: input.tenantOverrideDays, source: 'tenant-override' };
  }
  if (
    typeof input.planDays === 'number' &&
    Number.isInteger(input.planDays) &&
    input.planDays >= MEDIA_RETENTION_MIN_DAYS &&
    input.planDays <= MEDIA_RETENTION_MAX_DAYS
  ) {
    return { days: input.planDays, source: 'plan' };
  }
  return { days: MEDIA_RETENTION_DEFAULT_DAYS, source: 'default' };
}
