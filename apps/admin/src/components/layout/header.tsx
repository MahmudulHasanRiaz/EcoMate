import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger } from '@/components/ui/sidebar'
import { OrgSwitcher } from '@/components/layout/org-switcher'
import { HeaderUserMenu } from '@/components/layout/header-user-menu'
import { HeaderNotifications } from '@/components/layout/header-notifications'
import { HeaderActions } from '@/components/layout/header-actions'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { HeaderChromeContext } from '@/context/header-chrome-provider'
import { EcoMateLogo } from '@/assets/ecomate-logo'
import { usePublicBranding } from '@/features/auth/use-public-branding'
import { resolveBrandMark } from '@/features/auth/branding'
import { SafeImage } from '@/components/safe-image'

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
  ref?: React.Ref<HTMLElement>
  /** True only for the layout-rendered fallback (see ShellHeaderFallback). */
  fallback?: boolean
}

function MobileCenterBrand() {
  const { branding } = usePublicBranding()
  const mark = resolveBrandMark(branding)
  return (
    <div aria-hidden className='pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center sm:hidden'>
      {mark.src ? (
        <SafeImage src={mark.src} alt='' className='h-7 w-auto max-w-28 object-contain' />
      ) : (
        <EcoMateLogo className='size-6 text-primary' />
      )}
    </div>
  )
}

export function Header({ className, fixed, fallback, children, ...props }: HeaderProps) {
  const [offset, setOffset] = useState(0)

  useEffect(() => {
    const onScroll = () => {
      setOffset(document.body.scrollTop || document.documentElement.scrollTop)
    }
    document.addEventListener('scroll', onScroll, { passive: true })
    return () => document.removeEventListener('scroll', onScroll)
  }, [])

  // Canvas top bar: 48px — the console reference height (platform-admin
  // --em-topbar-height) — with a 1px hairline + 2px panel accent line
  // under it. --panel-accent is inherited from the [data-panel] ancestor
  // (set in the layout).
  const scrolling = offset > 10 && fixed

  return (
    <header
      data-shell-header={fallback ? 'fallback' : 'page'}
      className={cn(
        'z-50 h-12 border-b border-border bg-background/80 backdrop-blur-md supports-[backdrop-filter]:bg-background/70',
        fixed && 'header-fixed peer/header sticky top-0 w-[inherit]',
        className
      )}
      style={{
        boxShadow: `${scrolling ? '0 1px 2px rgb(15 22 48 / 0.06)' : ''}${
          scrolling ? ', ' : ''
        }inset 0 -2px 0 0 var(--panel-accent, transparent)`,
      }}
      {...props}
    >
      {/* One non-wrapping row at every width: page content (search, titles,
          actions) shrinks/truncates in the flexible middle, while the
          attendance + user cluster on the right never wraps or conflicts. */}
      <div className='relative flex h-full min-w-0 flex-nowrap items-center gap-1.5 px-2 sm:gap-3 sm:px-4'>
        <SidebarTrigger className='size-10 shrink-0 sm:size-8' />
        <Separator orientation='vertical' className='hidden h-5 shrink-0 min-[420px]:block' />
        {/* Page-supplied header content is marked "chrome already provided" so
            a screen that still renders its own ThemeSwitch/ProfileDropdown
            collapses to nothing instead of duplicating them. The header's own
            cluster below sits OUTSIDE this provider, so it is unaffected. */}
        <div className='flex min-w-0 flex-1 items-center gap-2 sm:gap-3 [&>*]:min-w-0'>
          <HeaderChromeContext value={true}>
            {children}
          </HeaderChromeContext>
          {/* Org (store) switcher — only renders for multi-org users. */}
          <OrgSwitcher />
        </div>
        <MobileCenterBrand />
        {/* No absolute centre brand: at 360px it sat on top of the
            search/org switcher and the right cluster (visual overlap,
            pointer-events-none so it also masked nothing). Store
            identity is the org switcher + sidebar drawer brand. */}
        {/* Right-hand cluster, outermost right: attendance (employees only,
            portalled into the slot) immediately left of the single account
            entry point. No standalone theme toggle — theme lives inside
            the user menu. Mobile when the clock applies (HR + Employee
            profile): compact clock pill stays here, account moves to the
            sidebar bottom; otherwise the account stays here — no empty
            bordered space either way. */}
        <div className='ms-auto flex shrink-0 items-center gap-0.5 sm:gap-1.5'>
          <HeaderActions />
          <HeaderNotifications />
          <div data-attendance-clock-slot className='flex shrink-0 items-center empty:hidden' />
          <HeaderUserMenu />
        </div>
      </div>
    </header>
  )
}

/**
 * One shell on every page (audit 2026-12-26: Payments / Landing Pages /
 * Billing / Inbox lost search, language and the whole header because
 * each page renders its own <Header> and some render none).
 *
 * The layout mounts this once; it renders the standard header — search,
 * language/theme/help/billing, notifications, attendance slot, account menu
 * — only while the current page has NOT rendered its own. A
 * MutationObserver watches for page headers mounting/unmounting across
 * navigation, so there is never a duplicate header and never a missing
 * one. Pages should still render <Header> with their own actions; this
 * is the safety net, not a replacement.
 */
export function ShellHeaderFallback() {
  const [show, setShow] = useState(false)

  useEffect(() => {
    let frame = 0
    const check = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setShow(!document.querySelector('[data-shell-header="page"]'))
      })
    }
    check()
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [])

  if (!show) return null
  return (
    <Header fixed fallback>
      <GlobalSearchBar />
    </Header>
  )
}
