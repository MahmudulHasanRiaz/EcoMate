import { type LinkProps } from '@tanstack/react-router'

type User = {
  name: string
  email: string
  avatar: string
}

type Team = {
  name: string
  logo: React.ElementType
  plan: string
}

type BaseNavItem = {
  title: string
  badge?: string
  icon?: React.ElementType
  feature?: string
  /** Any-of gate: shown when ANY listed feature is entitled. */
  anyFeatures?: string[]
  /** All-of gate: shown only when EVERY listed feature is entitled. */
  allFeatures?: string[]
  permissions?: string[]
  panel?: 'operational' | 'monitoring' | 'hr' | 'inbox' | 'packing'
  /** Presentational section label. No hue: one tenant brand accent only. */
  section?: string
}

type NavLink = BaseNavItem & {
  url: LinkProps['to'] | (string & {})
  items?: never
}

type NavCollapsible = BaseNavItem & {
  items: (BaseNavItem & { url: LinkProps['to'] | (string & {}) })[]
  url?: never
}

type NavItem = NavCollapsible | NavLink

type NavGroup = {
  title: string
  panel?: string
  icon?: React.ElementType
  items: NavItem[]
}

type SidebarData = {
  user: User
  teams: Team[]
  navGroups: NavGroup[]
}

export type { SidebarData, NavGroup, NavItem, NavCollapsible, NavLink }
