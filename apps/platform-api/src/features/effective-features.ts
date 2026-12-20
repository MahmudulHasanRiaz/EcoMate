/**
 * ONE definition of "the features a tenant effectively has".
 *
 * Features come from three places (design §10.3):
 *   1. the tenant's plan version features,
 *   2. the features of every ACTIVE add-on (attached now: startedAt ≤ now,
 *      not yet ended),
 *   3. the features unlocked by APPLIED one-time FEATURE_UNLOCK purchases.
 *
 * Every consumer must agree on this union. Before, only the registry
 * payload the tenant backend enforces from (`GET /internal/tenants/registry`)
 * did the union; the platform's own custom-domain gate read PLAN features
 * alone — so a custom-domain add-on attached "immediately" showed
 * "Attached" in the console while `POST /internal/tenants/:id/domains`
 * answered 403 "The current plan does not include custom domains"
 * (live bug 2026-12-04). Both call sites now use this module, so a gate
 * can never deny what the registry grants.
 */

import {
  EXPLICIT_ONLY_FEATURE_KEYS,
  FEATURE_KEYS,
} from '@ecomate/shared-types';
import { pruneToDependencyClosure } from './feature-dependencies';

/**
 * Prisma `where` for add-ons that are active at `now` — the single rule.
 *
 * Typed as the GENERATED Prisma input on purpose: an earlier version
 * returned `as const`, whose deeply-readonly `OR` tuple Prisma rejects
 * (`readonly [...]` is not assignable to the mutable
 * `SubscriptionAddOnWhereInput[]`). The invalid argument also made the
 * enclosing `findUnique`/`findMany` calls lose their select inference and
 * fall back to the bare `Tenant` model — 25 `nest build` errors that
 * `ts-jest` never showed because this app's tsconfig sets
 * `isolatedModules` (transpile-only). CI caught it; this type makes the
 * compiler catch it here first.
 */
export function activeAddOnWhere(
  now: Date,
): {
  startedAt: { lte: Date };
  OR: Array<{ endedAt: null } | { endedAt: { gt: Date } }>;
} {
  return {
    startedAt: { lte: now },
    OR: [{ endedAt: null }, { endedAt: { gt: now } }],
  };
}

/** Feature keys carried by active add-on rows (non-string entries dropped). */
/**
 * Canonical module add-on -> features. Console-created / legacy AddOn
 * rows can carry an empty `features` list (live ZAMMAM 2026-12-14:
 * Unified Inbox x10 + POS x10 attached and invoiced, yet Messaging/POS
 * vanished from Sales Channels and inbox channel cards were blank).
 * The slug is the module identity the customer bought, so its features
 * are granted even when the row's list is empty; row features still add.
 * Unified Inbox includes every channel micro: quantity = channels, and
 * each channel's connect gate checks its inbox_* key.
 */
export const MODULE_ADDON_FEATURES: Record<string, string[]> = {
  storefront: ['storefront', 'admin_stores'],
  'admin-unified-inbox': [
    'admin_unified_inbox',
    'inbox_facebook',
    'inbox_instagram',
    'inbox_whatsapp',
    'inbox_tiktok',
    'inbox_website_chat',
  ],
  'pos-system': ['pos_system'],
  'admin-hr': ['admin_hr'],
  'admin-accounting': ['admin_accounting'],
  'admin-landing-pages': ['admin_landing_pages'],
};

export function addOnFeaturesOf(
  rows:
    | Array<{ addOn: { features: unknown; slug?: unknown } | null }>
    | null
    | undefined,
): string[] {
  const out: string[] = [];
  for (const row of rows ?? []) {
    const slug = row.addOn?.slug;
    if (typeof slug === 'string') {
      out.push(...(MODULE_ADDON_FEATURES[slug.toLowerCase()] ?? []));
    }
    const features = row.addOn?.features;
    if (!Array.isArray(features)) continue;
    for (const feature of features) {
      if (typeof feature === 'string') out.push(feature);
    }
  }
  return out;
}

/** Feature keys unlocked by APPLIED FEATURE_UNLOCK purchases. */
export function unlockFeaturesOf(
  purchases: Array<{ type: string; effect: unknown }> | null | undefined,
): string[] {
  const out: string[] = [];
  for (const purchase of purchases ?? []) {
    if (purchase.type !== 'FEATURE_UNLOCK') continue;
    const effect = (purchase.effect ?? {}) as { features?: unknown };
    if (!Array.isArray(effect.features)) continue;
    for (const feature of effect.features) {
      if (typeof feature === 'string') out.push(feature);
    }
  }
  return out;
}

/**
 * The deduped effective feature list — plan first, then add-ons, then
 * unlocks (order is stable so snapshots diff cleanly).
 *
 * Dependency closure is enforced on the union: a feature whose catalogue
 * prerequisites are not in the effective set is pruned (transitively), so
 * the registry can never grant a child feature without its parent — a
 * legacy plan/add-on row or a detached prerequisite add-on cannot leak
 * the child surface. Write paths (plan create/version, add-on attach)
 * reject non-closed grants up front; this is the fail-closed backstop.
 */
export function effectiveTenantFeatures(parts: {
  planFeatures?: unknown;
  addOnFeatures?: string[];
  unlockFeatures?: string[];
}): string[] {
  const rawPlan = Array.isArray(parts.planFeatures)
    ? parts.planFeatures.filter((key): key is string => typeof key === 'string')
    : [];
  // '*' expands to the catalogue MINUS explicit-only keys
  // (store_migration: default locked in ALL plans, Boss 2026-12-21).
  // An explicit plan listing of an explicit-only key is also dropped;
  // only add-on attach / unlock below can re-add it.
  const plan = rawPlan.includes('*')
    ? FEATURE_KEYS.filter((key) => !EXPLICIT_ONLY_FEATURE_KEYS.has(key))
    : rawPlan.filter((key) => !EXPLICIT_ONLY_FEATURE_KEYS.has(key));
  return pruneToDependencyClosure([
    ...new Set([
      ...plan,
      ...(parts.addOnFeatures ?? []),
      ...(parts.unlockFeatures ?? []),
    ]),
  ]);
}
