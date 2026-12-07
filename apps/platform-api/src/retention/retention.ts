/**
 * Media retention policy (Slice 3, 2026-12-07) — pure resolution logic.
 *
 * Policy:
 * - Default retention for media/file content is 30 days.
 * - Resolution order: tenant override > plan `limits.mediaRetentionDays`
 *   > default 30 days. Only *extensions* are honoured: a value below 30
 *   is invalid and falls through to the next source (the API layers
 *   reject < 30 with 400; this resolver stays defensive for stale rows).
 * - Platform-owned content (the console media library) is retained in
 *   whole months, configured from console settings
 *   (`retention_settings` row, default 12 months).
 *
 * This file has no dependencies so the backend, the console docs, and
 * the tests can all share the same numbers.
 */

/** Default retention for tenant media/file content, in days. */
export const DEFAULT_MEDIA_RETENTION_DAYS = 30;
/** A tenant override / plan value may only extend retention, never shorten it. */
export const MIN_MEDIA_RETENTION_DAYS = 30;
/** Upper bound for a tenant override / plan value, in days. */
export const MAX_MEDIA_RETENTION_DAYS = 3650;

/** Default retention for platform-owned media (media library), in months. */
export const DEFAULT_PLATFORM_MEDIA_RETENTION_MONTHS = 12;
export const MIN_PLATFORM_MEDIA_RETENTION_MONTHS = 1;
export const MAX_PLATFORM_MEDIA_RETENTION_MONTHS = 120;

/** PlatformSetting row key holding `{ platformMediaRetentionMonths }`. */
export const RETENTION_SETTING_KEY = 'retention_settings';

export type MediaRetentionSource = 'tenant-override' | 'plan' | 'default';

export interface MediaRetentionResolution {
  days: number;
  source: MediaRetentionSource;
  /** The tenant override when one is set (null = inherit). */
  tenantOverrideDays: number | null;
  /** The plan value when one is set (null = no plan value). */
  planDays: number | null;
}

/** Valid tenant/plan retention days (integer, 30–3650), else null. */
export function parseMediaRetentionDays(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < MIN_MEDIA_RETENTION_DAYS || value > MAX_MEDIA_RETENTION_DAYS)
    return null;
  return value;
}

/** Read `mediaRetentionDays` out of a plan version `limits` JSON value. */
export function parsePlanMediaRetentionDays(limits: unknown): number | null {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits))
    return null;
  return parseMediaRetentionDays(
    (limits as Record<string, unknown>).mediaRetentionDays,
  );
}

/**
 * Resolve the effective retention for one tenant.
 * Precedence: tenant override > plan > default 30 days.
 */
export function resolveMediaRetentionDays(input: {
  tenantOverrideDays?: number | null;
  planLimits?: unknown;
}): MediaRetentionResolution {
  const tenantOverrideDays = parseMediaRetentionDays(
    input.tenantOverrideDays ?? null,
  );
  if (tenantOverrideDays !== null) {
    return {
      days: tenantOverrideDays,
      source: 'tenant-override',
      tenantOverrideDays,
      planDays: parsePlanMediaRetentionDays(input.planLimits),
    };
  }
  const planDays = parsePlanMediaRetentionDays(input.planLimits);
  if (planDays !== null) {
    return {
      days: planDays,
      source: 'plan',
      tenantOverrideDays: null,
      planDays,
    };
  }
  return {
    days: DEFAULT_MEDIA_RETENTION_DAYS,
    source: 'default',
    tenantOverrideDays: null,
    planDays: null,
  };
}

/** Valid platform retention in months (integer, 1–120), else null. */
export function parsePlatformMediaRetentionMonths(
  value: unknown,
): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (
    value < MIN_PLATFORM_MEDIA_RETENTION_MONTHS ||
    value > MAX_PLATFORM_MEDIA_RETENTION_MONTHS
  )
    return null;
  return value;
}

/** Cutoff instant: content created before this is past `days` retention. */
export function mediaRetentionCutoff(days: number, now = new Date()): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

/**
 * Cutoff instant for platform media retained `months` calendar months.
 * Calendar months (not 30-day blocks) so "12 months" means the same date
 * a year ago, matching what an operator expects from a months setting.
 */
export function platformMediaCutoff(months: number, now = new Date()): Date {
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - months);
  return cutoff;
}
