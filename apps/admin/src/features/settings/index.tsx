import { useState } from 'react'
import { PageInfo } from '@/components/page-info'
import { Outlet, useLocation } from '@tanstack/react-router'
import { Monitor, Palette, HardDrive, CreditCard, Settings as SettingsIcon, Truck, RefreshCw, Store, Package, FileText, Radio, List, Mail, MessageSquare, Globe, Shield, Printer, DatabaseBackup, ArrowRightLeft, Warehouse, CalendarClock, KeyRound } from 'lucide-react'
import { Separator } from '@/components/ui/separator'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Skeleton } from '@/components/ui/skeleton'
import { useFeatures } from '@/context/features-provider'
import { SidebarNav } from './components/sidebar-nav'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { useAuthStore } from '@/stores/auth-store'
import { isOwnerRole } from '@/lib/mfa-policy'
import {
  isPaymentPending,
  isPaymentPendingAllowedPath,
} from '@/features/payment-pending/payment-pending'

export function Settings() {
  const { pathname } = useLocation()
  const isMon = pathname.includes('/mon/')
  const [isLoading] = useState(false)
  // Every gated entry FAILS CLOSED while entitlements load (hasFeature
  // is false until verified) — the old fail-open showed add-on entries
  // (SMTP, Backup, Store Availability) to tenants without them.
  const { hasFeature } = useFeatures()
  const currentRole = useAuthStore((state) => state.auth.user?.role)
  const isOwner = isOwnerRole(currentRole)
  const showSmtp = hasFeature('smtp_server')
  const showStoreAvailability = hasFeature('admin_stores')
  const showBackup = hasFeature('db_backup')
  const showMigration = hasFeature('store_migration')
  const showStorefront = hasFeature('storefront')
  const showDomains = hasFeature('custom_domain')
  const showGateways = [
    'gateway_bkash', 'gateway_nagad', 'gateway_rocket',
    'gateway_sslcommerz', 'gateway_surjopay', 'gateway_aamarpay',
    'gateway_piprapay', 'gateway_manual', 'gateway_cod',
  ].some((key) => hasFeature(key))
  const showInventorySettings = hasFeature('admin_inventory')
  // Courier settings route requires any courier provider feature.
  const showCourier = [
    'courier_steadfast', 'courier_pathao', 'courier_redx', 'courier_carrybee',
    // Legacy umbrella + module key: plans carrying either include couriers.
    'courier_integration', 'admin_courier',
  ].some((key) => hasFeature(key))
  const showShipping = hasFeature('admin_shipments')
  const showTracking = [
    'integration_meta', 'integration_tiktok', 'integration_ga4',
    'integration_google_ads', 'integration_clarity', 'admin_tracking',
  ].some((key) => hasFeature(key))
  const showMenu = hasFeature('admin_cms')
  const showInbox = hasFeature('admin_unified_inbox')
  const showStorage = hasFeature('s3_storage')
  const showPriceLabel = hasFeature('admin_price_tags')
  const gate = (show: boolean, item: { title: string; href: string; icon: React.ReactElement; searchOnly?: boolean; keywords?: string }) =>
    show ? [item] : []

  const monNavGroups = [
    {
      groupLabel: 'General',
      items: [
        { title: 'System Settings', href: '/mon/settings/general', icon: <SettingsIcon size={18} /> },
      ],
    },
    {
      // Moved to Sales Channels -> Website (channel type; EcoMate Website is a platform inside).
      // Search-only: findable here, opens the website settings.
      groupLabel: 'Website',
      items: [
      ...gate(showStorefront, { title: 'Website', href: '/op/channels/website', icon: <Store size={18} />, searchOnly: true, keywords: 'logo branding homepage menu domain seo template pixel tracking checkout delivery contact social' }),
      ...gate(showStorefront, { title: 'Homepage & Menu', href: '/op/channels/website?section=homepage', icon: <Monitor size={18} />, searchOnly: true, keywords: 'homepage hero menu footer' }),
      ...gate(showStorefront, { title: 'Branding', href: '/op/channels/website?section=branding', icon: <Palette size={18} />, searchOnly: true, keywords: 'logo colour color favicon brand' }),
      ...gate(showDomains, { title: 'Domains', href: '/op/channels/website?section=seo', icon: <Globe size={18} />, searchOnly: true, keywords: 'domain canonical ssl' }),
      ...gate(showMenu, { title: 'Menu', href: '/op/channels/website?section=homepage', icon: <List size={18} />, searchOnly: true, keywords: 'menu navigation footer' }),
      // Per-website tracking lives in website settings; searching
      // "tracking" here must find it even when the tenant holds no
      // integration add-on (Tracking & Analytics below stays gated).
      ...gate(showStorefront, { title: 'Tracking', href: '/op/channels/website?section=tracking', icon: <Radio size={18} />, searchOnly: true, keywords: 'tracking pixel meta facebook tiktok ga4 google analytics tag manager clarity' }),
      ],
    },
    {
      groupLabel: 'Integrations',
      items: [
        ...gate(showGateways, { title: 'Payment Gateways', href: '/mon/settings/gateways', icon: <CreditCard size={18} /> }),
        ...gate(showInventorySettings, { title: 'Inventory', href: '/mon/settings/inventory', icon: <Warehouse size={18} /> }),
        ...gate(showCourier, { title: 'Courier', href: '/mon/settings/courier', icon: <Truck size={18} /> }),
        ...gate(showShipping, { title: 'Shipping', href: '/mon/settings/shipping', icon: <Package size={18} /> }),
        ...gate(showTracking, { title: 'Tracking & Analytics', href: '/mon/settings/tracking', icon: <Radio size={18} />, keywords: 'tracking pixel meta facebook tiktok ga4 google analytics tag manager clarity' }),
        ...(showSmtp
          ? [{ title: 'SMTP / Email', href: '/mon/settings/smtp', icon: <Mail size={18} /> }]
          : []),
        { title: 'SMS Notifications', href: '/mon/settings/sms', icon: <MessageSquare size={18} /> },
        ...gate(showInbox, { title: 'Inbox Business Hours', href: '/inbox/performance', icon: <CalendarClock size={18} />, searchOnly: true, keywords: 'inbox business hours sla idle timezone staff performance' }),
        { title: 'Auth & Integrations', href: '/mon/settings/auth', icon: <KeyRound size={18} /> },
        // Owner-only: hidden entirely for everyone else.
        ...(isOwner
          ? [{ title: 'Security', href: '/mon/settings/security', icon: <Shield size={18} /> }]
          : []),
      ],
    },
    ...(showStoreAvailability
      ? [
          {
            groupLabel: 'Catalog',
            items: [
              { title: 'Store Availability Rules', href: '/mon/settings/store-availability', icon: <CalendarClock size={18} /> },
            ],
          },
        ]
      : []),
    {
      groupLabel: 'Content',
      items: [
        ...gate(showStorage, { title: 'Storage', href: '/mon/settings/storage', icon: <HardDrive size={18} /> }),
      ],
    },
    {
      groupLabel: 'System',
      items: [
        { title: 'Order Statuses', href: '/mon/settings/order-statuses', icon: <RefreshCw size={18} /> },
        ...gate(showPriceLabel, { title: 'Price Label', href: '/mon/settings/price-label', icon: <Printer size={18} /> }),
        ...(showBackup
          ? [{ title: 'Backup', href: '/mon/settings/backup', icon: <DatabaseBackup size={18} /> }]
          : []),
        ...(showMigration
          ? [{ title: 'Migration', href: '/mon/settings/migration', icon: <ArrowRightLeft size={18} /> }]
          : []),
      ],
    },
  ]

  // Payment-pending: basic setup only. The settings subnav hides
  // every entry the route guard would bounce (gateways, courier,
  // SMTP, domains, tracking…); feature gates above still apply to
  // the entries that remain.
  const paymentPending = isPaymentPending(
    useEntitlementsStore((s) => s.accessState),
  )
  const navGroups = monNavGroups
    .map((group) => ({
      ...group,
      items: paymentPending
        ? group.items.filter((item) => isPaymentPendingAllowedPath(item.href))
        : group.items,
    }))
    .filter((group) => group.items.length > 0)

  if (isLoading) {
    return (
      <Main>
        <div className='p-6 space-y-4'>
          <Skeleton className='h-8 w-48' />
          <Skeleton className='h-96 w-full rounded-lg' />
        </div>
      </Main>
    )
  }

  // Profile settings are the signed-in user's own page, independent of
  // the generic store/panel Settings shell: no Settings heading, nav
  // dropdown, or store/system settings anywhere in its hierarchy.
  if (!isMon) {
    return (
      <>
        <Header>
          <GlobalSearchBar className='me-auto' />
          <ThemeSwitch />
          <ProfileDropdown />
        </Header>
        <Main>
          <Outlet />
        </Main>
      </>
    )
  }

  return (
    <>
      <Header>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main fixed>
        <div className='space-y-0.5'>
          <h1 className='flex items-center gap-2 text-2xl font-bold tracking-tight md:text-3xl'>Settings<PageInfo text='Configure system-level settings and third-party integrations.' /></h1>
        </div>
        <Separator className='my-4 lg:my-6' />
        <div className='flex flex-1 flex-col gap-2 overflow-hidden lg:flex-row lg:gap-6 lg:overflow-hidden'>
          <aside className='top-0 shrink-0 lg:sticky lg:w-60 lg:flex lg:flex-col lg:self-start lg:h-[calc(100dvh-11rem)] lg:overflow-y-auto lg:overscroll-contain lg:pe-1'>
            <SidebarNav groups={navGroups} />
          </aside>
          <div className='flex min-w-0 flex-1 overflow-y-auto p-1 pr-4'>
            <Outlet />
          </div>
        </div>
      </Main>
    </>
  )
}
