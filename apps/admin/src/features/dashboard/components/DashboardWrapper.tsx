'use client'

import { useMemo } from 'react'
import { Link } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { useDateFilter } from '../use-date-filter'
import { DateFilter } from './DateFilter'
import { ViewSwitch } from './ViewSwitch'
import { DashboardGrid } from './DashboardGrid'
import { monWidgets } from '../config/mon-widgets'
import { opWidgets } from '../config/op-widgets'
import { LayoutGrid } from 'lucide-react'
import { PageInfo } from '@/components/page-info'
import { riseStyle } from '@/components/ui/dashboard'
import { canAccess } from '../constants'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import type { RoleKey } from '../types'

// Import widgets for custom Operations layout
import { OperationalKpiStrip } from '../widgets/OperationalKpiStrip'
import { PendingOrders } from '../widgets/PendingOrders'
import { RecentOrders } from '../widgets/RecentOrders'
import { SystemAlerts } from '../widgets/SystemAlerts'
import { ActivityLog } from '../widgets/ActivityLog'
import { LowStockAlert } from '../widgets/LowStockAlert'
import { SubscriptionBanner } from '../widgets/SubscriptionBanner'

interface DashboardWrapperProps {
  route: 'mon' | 'op'
}

export function DashboardWrapper({ route }: DashboardWrapperProps) {
  const { preset, dateRange, view, setView } = useDateFilter()
  const userRole = (useAuthStore(s => s.auth.user?.role) || 'cashier') as RoleKey

  const configs = useMemo(() => {
    const all = route === 'mon' ? monWidgets : opWidgets
    return all.filter(cfg => canAccess(userRole, cfg.minRole))
  }, [route, userRole])

  return (
    <>
      <Header>
        <GlobalSearchBar className="me-auto" />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      
      {route === 'mon' ? (
        <Main className="mx-auto min-h-0 w-full max-w-[1600px] flex-1 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:pb-8">
          {/* min-w-0 chain + no flex-wrap: on mobile the title stacks above
              ONE scrollable preset row (DateFilter scrolls internally);
              wrapping here is what let the filter bar cut/overflow. */}
          <div className="mb-4 flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="page-header min-w-0">
              <span className="page-header-icon bg-info-soft text-info">
                <LayoutGrid className="size-4" />
              </span>
              <div className="min-w-0">
                <h1 className="text-lg font-semibold tracking-tight sm:text-xl">Management Dashboard</h1>
                <p className="text-xs text-muted-foreground">
                  Now · what needs attention — trends, profit and comparisons live in{' '}
                  <Link to="/mon/analytics" className="underline underline-offset-2">Analytics</Link>.
                </p>
              </div>
            </div>
            <DateFilter />
          </div>
          <SubscriptionBanner />
          <DashboardGrid
            configs={configs}
            widgetProps={{ dateRange, preset, userRole }}
          />
        </Main>
      ) : (
        <Main className="min-h-0 flex-1 space-y-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:space-y-4 md:pb-8">
          {/* Header section (Sticky) */}
          <div
            className="sticky top-0 z-20 border-b border-border bg-background"
            style={{ boxShadow: 'inset 0 -2px 0 0 var(--panel-accent, transparent)' }}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="page-header-icon bg-info-soft text-info">
                  <LayoutGrid className="size-4" />
                </span>
                <h1 className="truncate text-base font-semibold tracking-tight sm:text-lg">Operations</h1>
                {/* Was a hover-only title= span: did nothing on phone tap.
                    PageInfo is a tap popover and follows EN/BN. */}
                <PageInfo
                  text={view === 'pipeline'
                    ? 'Where orders created in the selected period stand now'
                    : 'What happened in the selected period'}
                />
              </div>
              <div className="flex w-full min-w-0 flex-col gap-2 sm:ms-auto sm:w-auto sm:flex-row sm:items-center sm:justify-end">
                <ViewSwitch view={view} onChange={setView} />
                <DateFilter />
              </div>
            </div>
          </div>

          {/* Level 1: Executive KPI Overview */}
          <OperationalKpiStrip
            dateRange={dateRange}
            preset={preset}
            userRole={userRole}
            isLoading={false}
            view={view}
          />

          {/* Level 2: Main Workspace */}
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(320px,3fr)] lg:items-stretch">
            {/* Main column: flexible, but never squeezes the rail below 320px. */}
            <div className="min-w-0 space-y-4 animate-rise" style={riseStyle(1)}>
              <PendingOrders
                dateRange={dateRange}
                preset={preset}
                userRole={userRole}
                isLoading={false}
                view={view}
              />
              <RecentOrders
                dateRange={dateRange}
                preset={preset}
                userRole={userRole}
                isLoading={false}
                view={view}
              />
            </div>

            {/* Rail: 320px minimum so panel headings do not wrap word-by-word. */}
            <div className="min-w-0 space-y-4 animate-rise" style={riseStyle(2)}>
              <SystemAlerts
                dateRange={dateRange}
                preset={preset}
                userRole={userRole}
                isLoading={false}
                view={view}
              />
              <ActivityLog
                dateRange={dateRange}
                preset={preset}
                userRole={userRole}
                isLoading={false}
                view={view}
              />
              <LowStockAlert
                dateRange={dateRange}
                preset={preset}
                userRole={userRole}
                isLoading={false}
                view={view}
              />
            </div>
          </div>
        </Main>
      )}
    </>
  )
}

