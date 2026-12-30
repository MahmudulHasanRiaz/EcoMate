'use client'

import { Check, ChevronsUpDown, Package, ShieldCheck, Users, Boxes, MessagesSquare, Store, type LucideIcon } from 'lucide-react'
import { getPosUrl } from '@/lib/utils'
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
    { name: 'Operational', key: 'operational', route: '/op', visible: true, logo: Package },
    { name: 'Admin', key: 'monitoring', route: '/mon', visible: role === 'superadmin' || role === 'admin', logo: ShieldCheck },
    { name: 'HR Management', key: 'hr', route: '/hr/overview', visible: canAccessHr, logo: Users },
    { name: 'Unified Inbox', key: 'inbox', route: '/inbox', visible: canAccessInbox, logo: MessagesSquare },
    { name: 'Packing Workspace', key: 'packing', route: '/op/packing', visible: canAccessPacking, logo: Boxes },
  ]
  const teams = allTeams.filter(t => t.visible)
  // POS Terminal is an app shortcut, not a workspace/menu (mapping):
  // shown only with the pos_system feature, opens the POS app.
  const showPosShortcut = hasFeature('pos_system')

  const active = teams.find(t => t.key === activePanel) || teams[0]

  // ⌘1–⌘5 (Ctrl on Windows) switch workspace in menu order — the
  // expert path; hints render beside each menu item. Never hijack
  // typing: inputs/textareas/contentEditable keep their keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      const index = Number(e.key) - 1
      if (!Number.isInteger(index) || index < 0 || index >= teams.length) return
      const target = e.target as HTMLElement | null
      if (
        target?.closest('input, textarea, select, [contenteditable="true"]')
      ) {
        return
      }
      e.preventDefault()
      const team = teams[index]
      setOpen(false)
      setActivePanel(team.key as PanelType)
      setOpenMobile(false)
      navigate({ to: team.route })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // teams identity changes per render; key on its stable signature.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teams.map((t) => t.key).join(','), navigate, setActivePanel, setOpenMobile])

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
              <span className="min-w-0 flex-1 whitespace-normal break-words text-start text-[12px] font-semibold leading-tight text-ink group-data-[collapsible=icon]:hidden">
                {active.name}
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
              {teams.map((team, index) => {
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
                    <span className="min-w-0 flex-1 truncate font-semibold">{team.name}</span>
                    {isActive && <Check className="size-3.5 shrink-0" />}
                    <kbd
                      aria-hidden
                      className="shrink-0 rounded border border-border/70 bg-muted/60 px-1 font-mono text-[10px] text-ink-muted"
                    >
                      ⌘{index + 1}
                    </kbd>
                  </DropdownMenuItem>
                )
              })}
              {showPosShortcut && (
                <DropdownMenuItem asChild className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-xs font-medium text-ink-muted hover:bg-surface-raised hover:text-ink">
                  <a href={getPosUrl()} target="_blank" rel="noopener noreferrer" onClick={() => { setOpen(false); setOpenMobile(false) }}>
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sunken text-ink-muted">
                      <Store className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-semibold">POS Terminal</span>
                  </a>
                </DropdownMenuItem>
              )}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
