import React, { createContext, useContext, useState, useEffect } from 'react'
import { useRouterState } from '@tanstack/react-router'

export type PanelType = 'operational' | 'monitoring' | 'hr' | 'inbox' | 'packing'

interface PanelContextType {
  activePanel: PanelType
  setActivePanel: (panel: PanelType) => void
}

const PanelContext = createContext<PanelContextType>({ activePanel: 'operational', setActivePanel: () => {} })

/**
 * Routes whose menu lives in Admin even though the URL is /op/…
 * (workspace mapping 2026-12-31: URLs unchanged, placement moved).
 * Without this the sidebar flipped back to Operational on click.
 */
const ADMIN_OWNED_PREFIXES = [
  '/op/channels', '/op/reviews', '/op/coupons', '/op/campaigns',
  '/op/marketing', '/op/referrals', '/op/landing-pages',
  '/op/expenses', '/op/expense-categories', '/op/accounting',
  '/op/blocked',
]

export function panelForLocation(pathname: string, search = ''): PanelType {
  const params = new URLSearchParams(search)
  if (pathname.startsWith('/op/packing')) return 'packing'
  if (pathname === '/op/media') {
    const folder = params.get('folder')
    if (folder === 'products') return 'operational'
    if (folder === 'hr') return 'hr'
    return 'monitoring'
  }
  if (pathname.includes('/mon')) return 'monitoring'
  if (pathname.includes('/hr')) return 'hr'
  if (pathname.includes('/inbox')) return 'inbox'
  if (ADMIN_OWNED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return 'monitoring'
  return 'operational'
}

export function PanelProvider({ children }: { children: React.ReactNode }) {
  const [activePanel, setActivePanel] = useState<PanelType>('operational')
  const routerState = useRouterState()

  useEffect(() => {
    setActivePanel(panelForLocation(routerState.location.pathname, routerState.location.searchStr))
  }, [routerState.location.pathname, routerState.location.searchStr])

  return <PanelContext value={{ activePanel, setActivePanel }}>{children}</PanelContext>
}

export const usePanel = () => useContext(PanelContext)
