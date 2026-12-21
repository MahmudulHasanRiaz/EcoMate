import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger } from '@/components/ui/sidebar'
import { OrgSwitcher } from '@/components/layout/org-switcher'
import { HeaderUserMenu } from '@/components/layout/header-user-menu'
import { HeaderChromeContext } from '@/context/header-chrome-provider'
import { EcoMateLogo } from '@/assets/ecomate-logo'

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
  ref?: React.Ref<HTMLElement>
}

export function Header({ className, fixed, children, ...props }: HeaderProps) {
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
      <div className='relative flex h-full min-w-0 flex-nowrap items-center gap-2 px-2.5 sm:gap-3 sm:px-4'>
        <SidebarTrigger className='size-8 shrink-0' />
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
        {/* Mobile centre: EcoMate logo + wordmark (search collapses to
            an icon on the left). Desktop keeps the page content. */}
        <div className='pointer-events-none absolute left-1/2 flex -translate-x-1/2 items-center gap-1.5 md:hidden' aria-hidden='true'>
          <EcoMateLogo className='size-5 text-primary' />
          <span className='text-sm font-bold tracking-tight'>EcoMate</span>
        </div>
        {/* Right-hand cluster, outermost right: attendance (employees only,
            portalled into the slot) immediately left of the single account
            entry point. No standalone theme toggle — theme lives inside
            the user menu. Mobile when the clock applies (HR + Employee
            profile): compact clock pill stays here, account moves to the
            sidebar bottom; otherwise the account stays here — no empty
            bordered space either way. */}
        <div className='ms-auto flex shrink-0 items-center gap-1 sm:gap-1.5'>
          <div data-attendance-clock-slot className='flex shrink-0 items-center empty:hidden' />
          <HeaderUserMenu />
        </div>
      </div>
    </header>
  )
}
