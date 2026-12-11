import { ForbiddenException } from '@nestjs/common';

/**
 * Per-provider Marketing Attribution micro add-on keys (packaging
 * slice C). Platform slugs are the seeded marketing platform slugs
 * (marketing.constants.ts) / OAuth provider slugs; the console-facing
 * aliases meta/google map to the same keys. `linkedin` has no micro
 * key and no sync adapter, so it stays unavailable exactly as before
 * (manual connect already rejects it for lack of an adapter).
 *
 * Each key gates connect + sync for that provider only. Reading
 * existing connections/campaigns/insights/history and disconnecting
 * stay allowed without the key, so a downgrade never hides or
 * destroys data.
 */
export const ATTRIBUTION_PROVIDER_FEATURES: Record<string, string> = {
  facebook: 'attribution_meta',
  meta: 'attribution_meta',
  google_ads: 'attribution_google',
  google: 'attribution_google',
  tiktok: 'attribution_tiktok',
};

export function attributionFeatureFor(
  providerSlug: string | null | undefined,
): string | null {
  if (!providerSlug) return null;
  return ATTRIBUTION_PROVIDER_FEATURES[providerSlug] ?? null;
}

interface CanUse {
  canUse(featureKey: string): boolean;
}

/** Fail-closed: no entitlements service (unit harness) = not granted.
 * In the app TenancyModule is global, so it is always present.
 * Providers without a micro key are not gated here. */
export function hasAttributionFeature(
  entitlements: CanUse | undefined,
  providerSlug: string | null | undefined,
): boolean {
  const feature = attributionFeatureFor(providerSlug);
  if (!feature) return true;
  return entitlements ? entitlements.canUse(feature) : false;
}

export function assertAttributionFeature(
  entitlements: CanUse | undefined,
  providerSlug: string | null | undefined,
): void {
  const feature = attributionFeatureFor(providerSlug);
  if (feature && !hasAttributionFeature(entitlements, providerSlug)) {
    throw new ForbiddenException({
      statusCode: 403,
      code: 'FEATURE_NOT_INCLUDED',
      feature,
      message: `Feature "${feature}" is not included in your plan`,
    });
  }
}
