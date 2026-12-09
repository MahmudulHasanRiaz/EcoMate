import type { ReactNode } from 'react'

import { useAuthStore } from '@/stores/auth-store'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Card, CardContent } from '@/components/ui/card'
import { canManageMarketing, canViewMarketing } from './api'

/**
 * Marketing Attribution access (Boss 2026-12-09): admin-only initially,
 * grantable via existing access presets (`view_marketing` /
 * `manage_marketing` from the backend permission catalogue; admins hold
 * every key by role default). Same pattern as the rest of admin
 * (`usePermission` in `@/lib/permissions`, sidebar `permissions: [...]`):
 * deny by default, backend stays the authority.
 *
 * This gate is reactive on purpose: the auth store is not persisted, so a
 * route `beforeLoad` check would see no user on hard refresh / OAuth
 * return and bounce even admins. The page renders only once the signed-in
 * user is known; until then it shows a checking state, never the data.
 */
export function useMarketingAccess() {
  const user = useAuthStore((s) => s.auth.user)
  return {
    user,
    canView: canViewMarketing(user),
    canManage: canManageMarketing(user),
  }
}

export function MarketingAccessGate({ title, children }: { title: string; children: ReactNode }) {
  const { user, canView } = useMarketingAccess()
  if (user && canView) return <>{children}</>
  return (
    <>
      <Header fixed>
        <div className="flex items-center gap-2">
          <h1 className="text-lg font-semibold">{title}</h1>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <Card>
          <CardContent className="p-5">
            {!user ? (
              <p className="text-sm text-muted-foreground">Checking access…</p>
            ) : (
              <>
                <p className="text-sm font-medium">Marketing Attribution is admin-only</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  Your account does not have access yet. An admin can grant it through an
                  access preset (View Marketing Attribution, or Manage Ad Accounts &amp;
                  Campaigns for connect/sync controls).
                </p>
              </>
            )}
          </CardContent>
        </Card>
      </Main>
    </>
  )
}
