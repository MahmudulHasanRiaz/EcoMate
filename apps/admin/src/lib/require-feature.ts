import { redirect } from '@tanstack/react-router'
import { useEntitlementsStore } from '@/stores/entitlements-store'

export function requireFeature(featureKey: string) {
  const store = useEntitlementsStore.getState()
  // The entitlements store hydrates `features` from the TENANT-SCOPED
  // localStorage cache synchronously at creation, so hasFeature() is
  // trustworthy here even before the layout's /entitlements/me fetch sets
  // `loaded` — beforeLoad runs before the layout mounts, so gating on
  // `loaded` bounced entitled tenants on refresh / direct navigation
  // (the courier route's requireAnyCourier never had the `loaded`
  // clause). The cache is keyed by tenant host, records its tenantId,
  // and is cleared on sign-out, so it cannot carry another tenant's
  // features into this guard. The backend enforces the same feature via
  // 403s, so trusting the scoped cache in this UI guard is safe.
  if (!store.hasFeature(featureKey)) {
    throw redirect({
      to: '/feature-unavailable',
      search: { feature: featureKey },
    })
  }
}

/** Any-of variant (e.g. tracking: one integration feature is enough). */
export function requireAnyFeature(featureKeys: string[]) {
  const store = useEntitlementsStore.getState()
  if (!featureKeys.some((key) => store.hasFeature(key))) {
    throw redirect({
      to: '/feature-unavailable',
      search: { feature: featureKeys[0] },
    })
  }
}
