'use client'

import { Check, ChevronsUpDown, Package, ShieldCheck, Users, Boxes, MessagesSquare, type LucideIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from '@tanstack/react-router'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '@/components/ui/sidebar'
import { usePanel, type PanelType } from '@/context/panel-provider'
import { usePermission } from '@/lib/permissions'
import { useAuthStore } from '@/stores/auth-store'
import { useEntitlementsStore } from '@/stores/entitlements-store'

type Team = {
  name: string
  key: PanelType | 'packing'
  plan: string
  route: string
  visible: boolean
  logo: LucideIcon
}

export function TeamSwitcher() {
  const { isMobile, setOpenMobile } = useSidebar()
  const { activePanel, setActivePanel } = usePanel()
  const role = useAuthStore(s => s.auth.user?.role || 'admin')
  const canViewHr = usePermission('view_hr')
  const canViewInbox = usePermission('view_inbox')
  // Select the feature LIST (not the stable hasFeature fn) so the
  // switcher re-renders when entitlements land / change tenant.
  const hasFeature = useEntitlementsStore(s => s.hasFeature)
  const navigate = useNavigate()
  const pathname = useLocation({ select: (location) => location.pathname })
  // Controlled so the workspace menu can never stay open across a
  // navigation (audit 2026-12-26); Radix closes it on outside click /
  // Escape, selecting a workspace closes it explicitly below.
  const [open, setOpen] = useState(false)
  useEffect(() => {
    setOpen(false)
  }, [pathname])

  // Both halves are required for EVERYONE (admins included): the
  // licence gates the HR panel, the role/permission gates the data
  // inside it. Admin role alone used to bypass the admin_hr licence.
  const canAccessHr =
    hasFeature('admin_hr') &&
    (role === 'superadmin' || role === 'admin' || canViewHr)

  // Unified Inbox is an add-on: the licence is required for everyone
  // (admins included), plus admin/superadmin role or view_inbox.
  const canAccessInbox =
    hasFeature('admin_unified_inbox') &&
    (role === 'superadmin' || role === 'admin' || canViewInbox)

  // Packing is licence-gated too (admin_packing) — role alone used to
  // show the workspace to admins on plans without it.
  const canAccessPacking =
    hasFeature('admin_packing') &&
    (role === 'superadmin' || role === 'admin' || role === 'packing_assistant')

  const allTeams: Team[] = [
    { name: 'Operational', key: 'operational', plan: 'Orders & Catalog', route: '/op', visible: true, logo: Package },
    { name: 'Admin', key: 'monitoring', plan: 'Settings & Overview', route: '/mon', visible: role === 'superadmin' || role === 'admin', logo: ShieldCheck },
    { name: 'HR Management', key: 'hr', plan: 'People & Payroll', route: '/hr/overview', visible: canAccessHr, logo: Users },
    { name: 'Unified Inbox', key: 'inbox', plan: 'Messenger · WhatsApp · More', route: '/inbox', visible: canAccessInbox, logo: MessagesSquare },
    { name: 'Packing Workspace', key: 'packing', plan: 'Order Packing Workspace', route: '/op/packing', visible: canAccessPacking, logo: Boxes },
  ]
  const teams = allTeams.filter(t => t.visible)

  const active = teams.find(t => t.key === activePanel) || teams[0]

  return (
    <SidebarMenu>
      <SidebarMenuItem className="px-1.5 pt-1.5">
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="default"
              aria-label="Switch workspace"
              title="Switch workspace"
              className="group h-auto min-h-9 w-full gap-2 rounded-md border border-border/60 bg-background/80 hover:bg-surface-raised px-2 py-1 text-left transition-all duration-150 data-[state=open]:bg-surface-raised shadow-2xs group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-1"
            >
              <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary-ink">
                <active.logo className="size-3.5" />
              </span>
              {/* No truncation on the top switcher (spec §4): long panel
                  names wrap instead of clipping behind an ellipsis. */}
              <span className="grid min-w-0 flex-1 text-start leading-tight group-data-[collapsible=icon]:hidden">
                <span className="whitespace-normal break-words text-[12px] font-semibold text-ink">{active.name}</span>
                <span className="whitespace-normal break-words text-[10px] font-medium text-ink-muted">{active.plan}</span>
              </span>
              <ChevronsUpDown className="size-3.5 shrink-0 text-ink-muted/70 group-data-[collapsible=icon]:hidden" aria-hidden />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-[min(260px,calc(100vw-16px))] rounded-lg border-border/60 p-1 shadow-pop"
            align="start"
            side={isMobile ? 'bottom' : 'right'}
            sideOffset={4}
            collisionPadding={8}
          >
            <DropdownMenuLabel className="px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
              Switch workspace
            </DropdownMenuLabel>
            <div className="space-y-0.5">
              {teams.map((team) => {
                const isActive = team.key === activePanel
                return (
                  <DropdownMenuItem
                    key={team.key}
                    onSelect={() => {
                      setOpen(false)
                      setActivePanel(team.key as PanelType)
                      setOpenMobile(false)
                      navigate({ to: team.route })
                    }}
                    className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                      isActive ? 'bg-primary-soft text-primary-ink' : 'text-ink-muted hover:bg-surface-raised hover:text-ink'
                    }`}
                  >
                    <span className={`flex size-6 shrink-0 items-center justify-center rounded-md ${isActive ? 'bg-primary-soft text-primary-ink' : 'bg-sunken text-ink-muted'}`}>
                      <team.logo className="size-3.5" />
                    </span>
                    <span className="grid min-w-0 flex-1 leading-tight">
                      <span className="truncate font-semibold">{team.name}</span>
                      <span className="truncate text-[10px] opacity-80">{team.plan}</span>
                    </span>
                    {isActive && <Check className="size-3.5 shrink-0" />}
                  </DropdownMenuItem>
                )
              })}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
