import { Link, useLocation } from '@tanstack/react-router'
import {
  CreditCard,
  Plug,
  Settings,
  UserRound,
  Zap,
} from 'lucide-react'
import { useLayout } from '@/context/layout-provider'
import { usePanel } from '@/context/panel-provider'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { sidebarData } from './data/sidebar-data'
import { NavGroup } from './nav-group'
import { formatBuildStamp } from '@/lib/build-stamp'
import { TeamSwitcher } from './team-switcher'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { useAuthStore } from '@/stores/auth-store'
import { filterNavItems } from './data/sidebar-filter'
import { InboxPlatformFilter } from '@/features/inbox/platform-filter'
import {
  PAYMENT_PENDING_COPY,
  isPaymentPending,
} from '@/features/payment-pending/payment-pending'
import { useAdminLanguage } from '@/lib/language'
import { HeaderUserMenu } from './header-user-menu'

const EMPTY_PERMISSIONS: string[] = []

// Configure-only: Saved Replies + Analytics & Performance are sidebar
// menus now (workspace mapping), never Settings entries.
const INBOX_SETTINGS_LINKS = [
  { title: 'Channels', url: '/inbox/channels', icon: Plug },
  { title: 'Auto Replies', url: '/inbox/auto-replies', icon: Zap },
] as const

function InboxSettingsGear() {
  const { setOpenMobile } = useSidebar()
  const href = useLocation({ select: (location) => location.href })
  const isActive = INBOX_SETTINGS_LINKS.some((link) =>
    href.startsWith(link.url),
  )
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              tooltip='Inbox settings'
              isActive={isActive}
              aria-haspopup='menu'
              aria-label='Inbox settings'
              className='nav-item group h-[30px] px-2 text-[12.5px] font-medium rounded-md gap-2'
            >
              <span className='nav-chip' aria-hidden>
                <Settings className='size-3.5' />
              </span>
              <span className='min-w-0 flex-1 truncate font-medium leading-tight'>
                Settings
              </span>
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side='right'
            align='end'
            sideOffset={6}
            className='rounded-lg border border-border/80 shadow-xl bg-popover/95 backdrop-blur-md min-w-[220px] p-0.5'
          >
            <DropdownMenuLabel className='px-2 py-1 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider'>
              Inbox settings
            </DropdownMenuLabel>
            <DropdownMenuSeparator className='bg-border/60 my-1' />
            <div className='space-y-0.5'>
              {INBOX_SETTINGS_LINKS.map((link) => (
                <DropdownMenuItem
                  key={link.url}
                  asChild
                  className='focus:bg-surface-raised rounded-md'
                >
                  <Link
                    to={link.url}
                    onClick={() => setOpenMobile(false)}
                    className='flex items-center gap-2 px-2 py-1 text-xs font-medium rounded-md transition-colors text-muted-foreground hover:text-foreground hover:bg-surface-raised'
                  >
                    <span className='nav-chip' aria-hidden>
                      <link.icon className='size-3' />
                    </span>
                    <span className='min-w-0 flex-1 truncate'>
                      {link.title}
                    </span>
                  </Link>
                </DropdownMenuItem>
              ))}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

export function AppSidebar() {
  const { collapsible, variant } = useLayout()
  const { activePanel } = usePanel()
  const features = useEntitlementsStore((s) => s.features)
  const paymentPending = isPaymentPending(
    useEntitlementsStore((s) => s.accessState),
  )
  const { language } = useAdminLanguage()
  const pendingCopy = PAYMENT_PENDING_COPY[language === 'bn' ? 'bn' : 'en']
  const permissions =
    useAuthStore((s) => s.auth.user?.permissions) ?? EMPTY_PERMISSIONS

  // Payment-pending (Boss, 2026-12-14): nav-hide the whole module
  // tree — only payment, basic setup and profile stay, in every
  // panel. The layout route guard enforces the same allowlist for
  // direct URLs; this is the visible half, never the enforcement.
  const canOpenBilling =
    permissions.includes('view_billing') ||
    permissions.includes('manage_billing')
  const pendingGroups = [
    {
      title: '',
      panel: undefined as string | undefined,
      items: [
        // Payment stays admin/preset-gated even while payment-pending:
        // staff without a billing grant get setup/profile only, never a
        // menu item whose route immediately bounces them out.
        ...(canOpenBilling
          ? [
              {
                title: pendingCopy.navPayment,
                url: '/mon/subscription',
                icon: CreditCard,
              },
            ]
          : []),
        {
          title: pendingCopy.navSetup,
          url: '/mon/settings/general',
          icon: Settings,
        },
        {
          title: pendingCopy.navProfile,
          url: '/op/my-profile',
          icon: UserRound,
        },
      ],
    },
  ]
  const mainGroups = paymentPending
    ? pendingGroups
    : sidebarData.navGroups
        .filter(
          (g) => g.title !== 'Footer' && (!g.panel || g.panel === activePanel),
        )
        .map((g) => ({ ...g, items: filterNavItems(g.items, features, permissions) }))
        .filter((g) => g.items.length > 0)

  const secondaryGroup = sidebarData.navGroups.find(
    (g) => g.title === 'Footer',
  )
  const footerItems = secondaryGroup?.items.filter(
    (item) => !item.panel || item.panel === activePanel,
  )
  const filteredFooter =
    !paymentPending && footerItems
      ? filterNavItems(footerItems, features, permissions)
      : []
  const role = useAuthStore((s) => s.auth.user?.role)
  // '*' (Special Custom Plan) opens every feature — a direct includes()
  // here hid the inbox gear from wildcard tenants. Admin/superadmin
  // align with the team switcher (role or view_inbox permission).
  const showInboxGear =
    !paymentPending &&
    activePanel === 'inbox' &&
    (features.includes('*') || features.includes('admin_unified_inbox')) &&
    (role === 'superadmin' || role === 'admin' || permissions.includes('view_inbox'))

  return (
    <Sidebar collapsible={collapsible} variant={variant}>
      <SidebarHeader className='gap-1 px-1.5 pb-1.5'>
        {/* No panel switcher while payment-pending: every panel is
            closed except billing/setup, so switching is a dead end. */}
        {paymentPending ? (
          <p className='px-3 py-2 text-[12.5px] font-semibold'>
            {pendingCopy.title}
          </p>
        ) : (
          <TeamSwitcher />
        )}
      </SidebarHeader>
      <SidebarContent className='gap-0'>
        {/* No scroll-fade mask here: the old `sidebar-fade` sticky
            gradient pseudo-elements permanently overlaid the top and
            bottom 1.25rem of the nav, making the first/last items look
            clipped. The content scrolls (overflow-y-auto) between the
            pinned header/footer instead. */}
        <nav aria-label='Primary' className='min-h-0 pb-1.5'>
          {mainGroups.map((props, idx) => (
            <NavGroup key={props.title || props.panel || idx} {...props} />
          ))}
        </nav>
        {/* Inbox panel sidebar is otherwise empty: platform filter
            (All default, brand logo + colour) lives here. */}
        {showInboxGear && <InboxPlatformFilter />}
      </SidebarContent>
      <SidebarFooter className='gap-1 px-1.5 pt-1.5'>
        {filteredFooter.length > 0 && (
          <NavGroup title='' items={filteredFooter} />
        )}
        {showInboxGear && <InboxSettingsGear />}
        <p className='px-1.5 pt-0.5 text-[10px] text-muted-foreground tabular-nums group-data-[collapsible=icon]:hidden' title='Build'>{formatBuildStamp()}</p>
        {/* Mobile + clock-applicable only (HR + Employee profile): account
            pinned at the sidebar bottom while the compact clock pill stays
            in the header. Otherwise the account stays in the header, so
            this renders nothing. */}
        <div className='flex flex-col gap-0.5 border-t border-border/60 pt-1.5 empty:hidden md:hidden'>
          <HeaderUserMenu placement='sidebar' />
        </div>
      </SidebarFooter>
      {/* No SidebarRail: it rendered a second "Toggle Sidebar" button
          alongside the header trigger (live audit duplicate-toggle). */}
    </Sidebar>
  )
}
