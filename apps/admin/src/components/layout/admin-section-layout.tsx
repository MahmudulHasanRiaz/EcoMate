import { Outlet } from '@tanstack/react-router'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { cn } from '@/lib/utils'

/**
 * Admin shell for a whole route section, guaranteed by the route layout
 * instead of each page remembering to render it.
 *
 * Why this exists (Boss, 2026-12-16): the Business Analytics subpages and
 * the CMS Pages screen are inside `_authenticated`, so the sidebar mounts —
 * but on mobile the sidebar is an off-canvas sheet whose only trigger
 * (`SidebarTrigger`) lives in the per-page `<Header>`. Those pages rendered
 * a bare `<div>` with no Header/Main, so on a phone they opened as a blank
 * canvas with no menu and no way back. A section layout makes the top bar
 * (menu trigger, search, account) structural: every current and future
 * child route inherits it, and no page can opt out by omission.
 *
 * `flush` is for sections whose pages already carry their own page padding
 * (analytics: `p-4 sm:p-6`); Main then adds none, so padding never doubles.
 * Sections without page padding (CMS Pages) get Main's standard padding.
 */
export function AdminSectionLayout({ flush = false }: { flush?: boolean }) {
  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      <Main className={cn('min-w-0', flush && 'p-0 sm:p-0 md:p-0')}>
        <Outlet />
      </Main>
    </>
  )
}
