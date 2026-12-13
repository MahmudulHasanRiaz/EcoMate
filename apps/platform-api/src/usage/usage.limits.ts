import { BadRequestException } from '@nestjs/common';
import {
  LIMIT_KEYS,
  LIMIT_LABELS,
  LimitKey,
  coerceLimit,
  isLimitKey,
} from '@ecomate/shared-types';

export interface LimitOverrideLike {
  key: string;
  value: number;
  note?: string | null;
}

export interface EffectiveLimitRow {
  key: LimitKey;
  label: string;
  /** Value declared by the plan version (null = unlimited). */
  planLimit: number | null;
  /** Tenant-specific override (null = none). */
  override: number | null;
  /** Effective value enforced by the tenant runtime. */
  limit: number | null;
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

/**
 * Overrides win over the plan, including when the plan does not define the key.
 * Unknown plan keys are preserved so future limit keys keep flowing to the
 * tenant runtime untouched.
 */
export function mergePlanLimitsWithOverrides(
  planLimits: unknown,
  overrides: LimitOverrideLike[],
): Record<string, unknown> {
  const merged = plainObject(planLimits);
  for (const override of overrides) {
    if (!override || !isLimitKey(override.key)) continue;
    const value = coerceLimit(override.value);
    if (value === null) continue;
    merged[override.key] = value;
  }
  return merged;
}

export function describeLimits(
  planLimits: unknown,
  overrides: LimitOverrideLike[],
): EffectiveLimitRow[] {
  const merged = mergePlanLimitsWithOverrides(planLimits, overrides);
  const plan = plainObject(planLimits);
  const overrideMap = new Map<string, number>();
  for (const override of overrides) {
    if (!override || !isLimitKey(override.key)) continue;
    const value = coerceLimit(override.value);
    if (value !== null) overrideMap.set(override.key, value);
  }

  return LIMIT_KEYS.map((key) => {
    const planLimit = coerceLimit(plan[key]);
    const override = overrideMap.get(key) ?? null;
    return {
      key,
      label: LIMIT_LABELS[key],
      planLimit,
      override,
      limit: override ?? planLimit ?? coerceLimit(merged[key]),
    };
  });
}

/**
 * Percent of the effective limit consumed. Over-limit values intentionally go
 * above 100 so the console can flag them; the bar itself clamps its width.
 */
export function usagePercent(
  used: number | null | undefined,
  limit: number | null | undefined,
): number | null {
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return null;
  if (limit === 0) return used > 0 ? 100 : 0;
  return Math.round((used / limit) * 100);
}

const DHAKA_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar day (YYYY-MM-DD) in the tenant's operating timezone. */
export function formatDhakaDate(date: Date): string {
  return DHAKA_DATE.format(date);
}

/** UTC midnight for a Dhaka calendar day, matching Prisma's `@db.Date`. */
export function dhakaDateOnly(date: Date): Date {
  return new Date(`${formatDhakaDate(date)}T00:00:00.000Z`);
}

/**
 * Write-time limit validation (plan create/version, add-on create/update).
 * Stored limits used to accept any JSON object: an unknown key was silently
 * ignored by the runtime (the operator believed a cap existed) and a
 * negative value coerced to "unlimited" at read time. Both are operator
 * errors and are rejected here instead. `extraKeys` covers plan-only
 * extension keys validated elsewhere (mediaRetentionDays).
 */
export function assertValidLimits(
  limits: unknown,
  extraKeys: readonly string[] = [],
): void {
  if (limits === undefined || limits === null) return;
  if (typeof limits !== 'object' || Array.isArray(limits)) {
    throw new BadRequestException('limits must be an object of limit key to number');
  }
  const allowed = new Set<string>([...LIMIT_KEYS, ...extraKeys]);
  for (const [key, value] of Object.entries(limits as Record<string, unknown>)) {
    if (!allowed.has(key)) {
      throw new BadRequestException(
        `Unknown limit key: ${key}. Known keys: ${[...allowed].join(', ')}.`,
      );
    }
    if (extraKeys.includes(key)) continue; // validated by its own rule
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new BadRequestException(
        `limits.${key} must be a non-negative number (omit the key for unlimited)`,
      );
    }
  }
}

/**
 * Merge add-on limit grants into the plan/override limits. An add-on grant
 * can only RAISE a finite cap, never reduce one — and an absent key means
 * UNLIMITED, so a finite add-on value must not turn an unlimited plan
 * limit into a capped one (the old registry merge did exactly that:
 * plan without `products` + add-on granting 500 capped the tenant at 500).
 * Unknown keys and negative/non-finite values in stored add-on rows are
 * ignored (write paths reject them; this is the read-side backstop).
 */
export function mergeAddOnLimits(
  base: Record<string, unknown>,
  addOnLimitsList: Array<
    unknown | { limits: unknown; quantity?: number | null }
  >,
): Record<string, unknown> {
  const merged = { ...base };
  for (const entry of addOnLimitsList) {
    // Entries may carry a bought quantity (direct-purchase Inbox/POS
    // units): the limit grant scales by quantity.
    const wrapped =
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      'limits' in (entry as Record<string, unknown>);
    const limits = wrapped
      ? (entry as { limits: unknown }).limits
      : entry;
    const quantity = wrapped
      ? Math.max(
          1,
          Math.floor(
            Number((entry as { quantity?: number | null }).quantity ?? 1) ||
              1,
          ),
        )
      : 1;
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) continue;
    for (const [key, value] of Object.entries(limits as Record<string, unknown>)) {
      if (!isLimitKey(key)) continue;
      const rawGrant = coerceLimit(value);
      const grant = rawGrant === null ? null : rawGrant * quantity;
      if (grant === null) continue;
      const current = coerceLimit(merged[key]);
      // current === null means unlimited (absent/invalid): never reduce.
      if (current !== null && grant > current) merged[key] = grant;
    }
  }
  return merged;
}
