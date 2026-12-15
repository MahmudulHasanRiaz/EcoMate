import { useEffect, useState } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { defaultPanelRoute } from '@/lib/default-panel'
import { useAuthStore } from '@/stores/auth-store'
import { useEntitlementsStore } from '@/stores/entitlements-store'

/**
 * Admin root landing. Owner/Admin default to the Monitoring panel,
 * everyone else to Operational (Boss, 2026-12-15) — see
 * lib/default-panel.ts for the plan-feature exception. The decision
 * needs the tenant role + plan entitlements, which land after mount
 * (layout /auth/me + /entitlements/me), so this is a component that
 * waits briefly instead of a beforeLoad redirect that would have to
 * guess. Explicit deep links and post-sign-in `redirect` targets never
 * pass through here.
 */
function DefaultPanelLanding() {
  const navigate = useNavigate()
  const role = useAuthStore((s) => s.auth.user?.role)
  const features = useEntitlementsStore((s) => s.features)
  const entitlementsLoaded = useEntitlementsStore((s) => s.loaded)
  // Entitlements fetch failure must not strand an Owner/Admin on the
  // loader: after a short wait, fall back to Operational (the panel
  // switcher still reaches Monitoring).
  const [timedOut, setTimedOut] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setTimedOut(true), 4000)
    return () => clearTimeout(t)
  }, [])

  const target =
    defaultPanelRoute(role, features, entitlementsLoaded) ??
    (timedOut && role ? '/op/overview' : null)

  useEffect(() => {
    if (target) navigate({ to: target, replace: true })
  }, [target, navigate])

  return (
    <div className='flex min-h-[50dvh] items-center justify-center'>
      <EcoMateLoader size='lg' />
    </div>
  )
}

export const Route = createFileRoute('/_authenticated/')({
  component: DefaultPanelLanding,
})
