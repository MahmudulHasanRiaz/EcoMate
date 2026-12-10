import { useState } from 'react'
import { Outlet, useLocation } from '@tanstack/react-router'
import { Monitor, Palette, HardDrive, CreditCard, Settings as SettingsIcon, Truck, RefreshCw, Store, Package, FileText, Radio, List, Mail, MessageSquare, Globe, Shield, Printer, DatabaseBackup } from 'lucide-react'
import { Separator } from '@/components/ui/separator'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Skeleton } from '@/components/ui/skeleton'
import { useFeatures } from '@/context/features-provider'
import { SidebarNav } from './components/sidebar-nav'

export function Settings() {
  const { pathname } = useLocation()
  const isMon = pathname.includes('/mon/')
  const [isLoading] = useState(false)
  // SMTP is a separate add-on (Boss point 1): hide the nav entry for
  // tenants without the smtp_server feature. While entitlements are
  // still loading, keep the entry (fail open) to avoid nav flicker.
  const { hasFeature, loading: featuresLoading } = useFeatures()
  const showSmtp = featuresLoading || hasFeature('smtp_server')
  // Store Availability Rules is gated by the admin_stores feature (Phase 9
  // central-commerce); fail open while entitlements load, like SMTP above.
  const showStoreAvailability = featuresLoading || hasFeature('admin_stores')
  // Backup is a separate add-on: hide the nav entry for tenants without
  // the db_backup feature; fail open while entitlements load, like SMTP.
  const showBackup = featuresLoading || hasFeature('db_backup')

  const monNavGroups = [
    {
      groupLabel: 'General',
      items: [
        { title: 'System Settings', href: '/mon/settings/general', icon: <SettingsIcon size={18} /> },
      ],
    },
    {
      groupLabel: 'Storefront',
      items: [
      { title: 'Storefront', href: '/mon/settings/storefront', icon: <Store size={18} /> },
      { title: 'Homepage Sections', href: '/mon/settings/homepage', icon: <Monitor size={18} /> },
      { title: 'Branding & Identity', href: '/mon/settings/branding', icon: <Palette size={18} /> },
      { title: 'Custom Domains', href: '/mon/settings/domains', icon: <Globe size={18} /> },
      ],
    },
    {
      groupLabel: 'Integrations',
      items: [
        { title: 'Payment Gateways', href: '/mon/settings/gateways', icon: <CreditCard size={18} /> },
        { title: 'Inventory', href: '/mon/settings/inventory', icon: <Package size={18} /> },
        { title: 'Courier', href: '/mon/settings/courier', icon: <Truck size={18} /> },
        { title: 'Shipping', href: '/mon/settings/shipping', icon: <Package size={18} /> },
        { title: 'Tracking & Analytics', href: '/mon/settings/tracking', icon: <Radio size={18} /> },
        ...(showSmtp
          ? [{ title: 'SMTP / Email', href: '/mon/settings/smtp', icon: <Mail size={18} /> }]
          : []),
        { title: 'SMS Notifications', href: '/mon/settings/sms', icon: <MessageSquare size={18} /> },
        { title: 'Auth & Integrations', href: '/mon/settings/auth', icon: <Shield size={18} /> },
      ],
    },
    ...(showStoreAvailability
      ? [
          {
            groupLabel: 'Catalog',
            items: [
              { title: 'Store Availability Rules', href: '/mon/settings/store-availability', icon: <Package size={18} /> },
            ],
          },
        ]
      : []),
    {
      groupLabel: 'Content',
      items: [
        { title: 'Menu', href: '/mon/settings/menu', icon: <List size={18} /> },
        { title: 'Storage', href: '/mon/settings/storage', icon: <HardDrive size={18} /> },
      ],
    },
    {
      groupLabel: 'System',
      items: [
        { title: 'Order Statuses', href: '/mon/settings/order-statuses', icon: <RefreshCw size={18} /> },
        { title: 'Price Label', href: '/mon/settings/price-label', icon: <Printer size={18} /> },
        ...(showBackup
          ? [{ title: 'Backup', href: '/mon/settings/backup', icon: <DatabaseBackup size={18} /> }]
          : []),
      ],
    },
  ]

  const navGroups = monNavGroups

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
          <h1 className='text-2xl font-bold tracking-tight md:text-3xl'>Settings</h1>
          <p className='text-muted-foreground'>
            Configure system-level settings, storefront appearance, and third-party integrations.
          </p>
        </div>
        <Separator className='my-4 lg:my-6' />
        <div className='flex flex-1 flex-col space-y-2 overflow-hidden md:space-y-2 lg:flex-row lg:space-y-0 lg:space-x-12 lg:overflow-hidden'>
          <aside className='top-0 lg:sticky lg:w-1/5 lg:flex lg:flex-col lg:overflow-hidden lg:self-start lg:max-h-[calc(100vh-10rem)]'>
            <SidebarNav groups={navGroups} />
          </aside>
          <div className='flex w-full overflow-y-auto p-1 pr-4'>
            <Outlet />
          </div>
        </div>
      </Main>
    </>
  )
}
