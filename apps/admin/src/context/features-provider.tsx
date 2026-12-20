import { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react'
import { apiClient } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { useEntitlementsStore } from '@/stores/entitlements-store'

interface EntitlementsResponse {
  tenantId?: string | null
  planName: string | null
  subscriptionStatus: string | null
  accessState: string
  features: string[]
  limits: Record<string, unknown>
  validUntil: string | null
}

interface FeaturesContextType {
  features: string[]
  planName: string | null
  accessState: string | null
  hasFeature: (key: string) => boolean
  loading: boolean
  error: string | null
}

const FeaturesContext = createContext<FeaturesContextType>({
  features: [],
  planName: null,
  accessState: null,
  hasFeature: () => false,
  loading: true,
  error: null,
})

export function FeaturesProvider({ children }: { children: React.ReactNode }) {
  const [features, setFeatures] = useState<string[]>([])
  const [planName, setPlanName] = useState<string | null>(null)
  const [accessState, setAccessState] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // This provider wraps the whole app (main.tsx), so it mounts on public
  // auth pages too. Entitlements are meaningless without a session — and
  // firing the call logged-out 401s, which used to drive the 401
  // interceptor's 30s refresh loop and bounce the user to sign-in with
  // "session expired" (reported live 2026-11-22 on the OTP page). Gate on
  // the BA session flag, like the authenticated layout already does: the
  // effect re-runs when the session appears at login, and clears stale
  // entitlements at logout.
  const isSignedIn = useAuthStore((s) => s.auth.isSignedIn)
  // isSignedIn starts false on every load until the session bridge
  // resolves, so only a true -> false transition is a real sign-out.
  const wasSignedInRef = useRef(false)

  useEffect(() => {
    if (!isSignedIn) {
      setFeatures([])
      setPlanName(null)
      setAccessState(null)
      setError(null)
      setLoading(false)
      // Sign-out must not leave this tenant's feature list cached for
      // the next account on the same origin (shared browser / custom
      // domain org switch) — clear the persisted entitlements too.
      // Only on a real sign-out transition: the initial false (session
      // not resolved yet) must keep the scoped cache for route guards.
      if (wasSignedInRef.current) {
        useEntitlementsStore.getState().clearEntitlements()
      }
      wasSignedInRef.current = false
      return
    }
    wasSignedInRef.current = true
    // Fail closed while (re)loading: a previous account/tenant's list
    // must never keep gates open until the fresh response lands.
    setFeatures([])
    setPlanName(null)
    setAccessState(null)
    setError(null)
    setLoading(true)
    let cancelled = false
    apiClient
      .get<EntitlementsResponse>('/entitlements/me')
      .then((res) => {
        if (cancelled) return
        const next = res.data.features || []
        setFeatures(next)
        // Keep the tenant-scoped store (sidebar / route guards) in sync
        // with the verified tenant identity from the response.
        useEntitlementsStore
          .getState()
          .setFeatures(
            next,
            res.data.tenantId ?? null,
            res.data.accessState ?? null,
          )
        setPlanName(res.data.planName ?? null)
        setAccessState(res.data.accessState ?? null)
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        // Fail closed: an entitlements error means no verified feature
        // list, so gated UI stays hidden instead of keeping whatever
        // list was in state from a previous session/tenant.
        setFeatures([])
        setPlanName(null)
        setAccessState(null)
        setError(err?.message || 'Failed to load plan entitlements')
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [isSignedIn])

  // Fail closed while loading: consumers must not treat "not loaded
  // yet" as entitled (the settings subnav used to fail open here).
  const hasFeature = useCallback(
    (key: string) =>
      !loading &&
      ((features.includes('*') && key !== 'store_migration') ||
        features.includes(key)),
    [features, loading],
  )

  return (
    <FeaturesContext value={{ features, planName, accessState, hasFeature, loading, error }}>
      {children}
    </FeaturesContext>
  )
}

export const useFeatures = () => useContext(FeaturesContext)
