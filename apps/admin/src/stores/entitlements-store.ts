import { create } from 'zustand'

const EVERYTHING_FEATURE = '*'

/**
 * Entitlements cache is TENANT-SCOPED. The admin app is served per tenant
 * host, but the same origin can serve a different tenant/account after an
 * org switch on a custom domain or a sign-out/sign-in on a shared browser.
 * The old unscoped keys (`ecomate_entitlements`, `eco_mate_features`)
 * leaked the previous tenant's feature list into the sidebar and route
 * guards until the fresh /entitlements/me landed. The cache now lives
 * under a per-host key and records which tenant it belongs to; a tenant
 * change discards the previous list instead of diffing against it, and
 * sign-out clears it entirely (see FeaturesProvider).
 */
const LEGACY_KEYS = [
  'ecomate_entitlements',
  'ecomate_previous_entitlements',
  'eco_mate_features',
]

export function entitlementsCacheKey(host?: string): string {
  const h =
    host ??
    (typeof window !== 'undefined' ? window.location.hostname : 'unknown')
  return `ecomate_entitlements:${h}`
}

function previousCacheKey(host?: string): string {
  return `${entitlementsCacheKey(host)}:previous`
}

interface CachedEntitlements {
  tenantId: string | null
  features: string[]
  /**
   * Server-reported access state (full/grace/payment_pending/…),
   * cached in the same tenant-scoped envelope so the payment-pending
   * gate applies on first paint instead of flashing the full nav
   * until /entitlements/me lands. Null = unknown (older cache, or
   * never verified) — unknown never gates; the fresh fetch decides.
   */
  accessState: string | null
}

function loadCached(key: string): CachedEntitlements {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return { tenantId: null, features: [], accessState: null }
    const parsed = JSON.parse(raw)
    // Scoped envelope only — a bare array is a legacy unscoped payload
    // and must never be trusted for this tenant.
    if (parsed && Array.isArray(parsed.features)) {
      return {
        tenantId: typeof parsed.tenantId === 'string' ? parsed.tenantId : null,
        features: parsed.features.filter((f: unknown) => typeof f === 'string'),
        accessState:
          typeof parsed.accessState === 'string' ? parsed.accessState : null,
      }
    }
    return { tenantId: null, features: [], accessState: null }
  } catch {
    return { tenantId: null, features: [], accessState: null }
  }
}

function saveCached(key: string, value: CachedEntitlements) {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        tenantId: value.tenantId,
        features: [...value.features].sort(),
        accessState: value.accessState,
      }),
    )
  } catch { /* ignore */ }
}

function dropLegacyKeys() {
  try {
    for (const key of LEGACY_KEYS) localStorage.removeItem(key)
  } catch { /* ignore */ }
}

dropLegacyKeys()
const initialCache = loadCached(entitlementsCacheKey())
const initialPrevious = loadCached(previousCacheKey())

interface EntitlementsStore {
  features: string[]
  previousFeatures: string[]
  /** Tenant the current feature list belongs to (null until verified). */
  tenantId: string | null
  /** Access state for `tenantId` only; null until verified. */
  accessState: string | null
  loaded: boolean
  setFeatures: (
    features: string[],
    tenantId?: string | null,
    accessState?: string | null,
  ) => { added: string[]; removed: string[] }
  hasFeature: (key: string) => boolean
  clearPreviousFeatures: () => void
  /** Sign-out / account switch: drop features AND the persisted cache. */
  clearEntitlements: () => void
}

/**
 * hasFeature is rebuilt (new identity) on every feature-list change.
 * Many surfaces subscribe with `useEntitlementsStore((s) => s.hasFeature)`;
 * a stable function identity meant zustand never re-rendered them when
 * entitlements landed after mount, so locked providers / plan-excluded
 * entries stayed visible until some unrelated render (audit 2026-12-26).
 */
function makeHasFeature(
  getFeatures: () => string[],
): (key: string) => boolean {
  // Reads the live list, never a captured snapshot: a stale closure
  // over the previous array made requireFeature bounce entitled
  // tenants whenever features were replaced outside setFeatures.
  return (key) => {
    const features = getFeatures()
    return features.includes(EVERYTHING_FEATURE) || features.includes(key)
  }
}

export const useEntitlementsStore = create<EntitlementsStore>((set, get) => ({
  features: initialCache.features,
  hasFeature: makeHasFeature(() => get().features),
  previousFeatures:
    initialPrevious.tenantId === initialCache.tenantId
      ? initialPrevious.features
      : [],
  tenantId: initialCache.tenantId,
  accessState: initialCache.accessState,
  loaded: false,
  setFeatures: (features, tenantId, accessState) => {
    const state = get()
    const nextTenantId = tenantId ?? state.tenantId
    // A different tenant's list must never diff against (or inherit)
    // the previous tenant's — no added/removed toast, no stale gates.
    const sameTenant =
      !nextTenantId || !state.tenantId || nextTenantId === state.tenantId
    const prev = sameTenant ? state.previousFeatures : []
    const sorted = [...features].sort()
    const prevSorted = [...prev].sort()

    const added = prev.length > 0
      ? features.filter(f => !prevSorted.includes(f))
      : []
    const removed = prev.length > 0
      ? prev.filter(f => !sorted.includes(f))
      : []

    // Access state is tenant-scoped like the feature list: a caller
    // that omits it keeps the current state ONLY for the same tenant;
    // a tenant switch without a fresh state resets to unknown rather
    // than inheriting the previous tenant's payment-pending gate.
    const nextAccessState =
      accessState !== undefined
        ? accessState
        : sameTenant
          ? state.accessState
          : null
    saveCached(entitlementsCacheKey(), {
      tenantId: nextTenantId,
      features,
      accessState: nextAccessState,
    })
    saveCached(previousCacheKey(), {
      tenantId: nextTenantId,
      features,
      accessState: nextAccessState,
    })
    set({
      features,
      hasFeature: makeHasFeature(() => get().features),
      previousFeatures: features,
      tenantId: nextTenantId,
      accessState: nextAccessState,
      loaded: true,
    })
    return { added, removed }
  },
  clearPreviousFeatures: () => {
    saveCached(previousCacheKey(), {
      tenantId: get().tenantId,
      features: [],
      accessState: get().accessState,
    })
    set({ previousFeatures: [] })
  },
  clearEntitlements: () => {
    try {
      localStorage.removeItem(entitlementsCacheKey())
      localStorage.removeItem(previousCacheKey())
    } catch { /* ignore */ }
    dropLegacyKeys()
    set({
      features: [],
      hasFeature: makeHasFeature(() => get().features),
      previousFeatures: [],
      tenantId: null,
      accessState: null,
      loaded: false,
    })
  },
}))
