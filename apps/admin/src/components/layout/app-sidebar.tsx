import { useLayout } from '@/context/layout-provider'
import { usePanel } from '@/context/panel-provider'
import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarRail } from '@/components/ui/sidebar'
import { sidebarData } from './data/sidebar-data'
import { NavGroup } from './nav-group'
import { NavUser } from './nav-user'
import { TeamSwitcher } from './team-switcher'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { useAuthStore } from '@/stores/auth-store'
import { filterNavItems } from './data/sidebar-filter'

const EMPTY_PERMISSIONS: string[] = []

export function AppSidebar() {
  const { collapsible, variant } = useLayout()
  const { activePanel } = usePanel()
  const features = useEntitlementsStore((s) => s.features)
  const permissions = useAuthStore((s) => s.auth.user?.permissions) ?? EMPTY_PERMISSIONS

  const mainGroups = sidebarData.navGroups
    .filter((g) => g.title !== 'Secondary' && (!g.panel || g.panel === activePanel))
    .map((g) => ({ ...g, items: filterNavItems(g.items, features, permissions) }))
    .filter((g) => g.items.length > 0)

  const secondaryGroup = sidebarData.navGroups.find((g) => g.title === 'Secondary')
  const footerItems = secondaryGroup?.items.filter(
    (item) => !item.panel || item.panel === activePanel
  )
  const filteredFooter = footerItems ? filterNavItems(footerItems, features, permissions) : []

  return (
    <Sidebar collapsible={collapsible} variant={variant}>
      <SidebarHeader>
        <TeamSwitcher />
      </SidebarHeader>
      <SidebarContent>
        {/* No scroll-fade mask here: the old `sidebar-fade` sticky
            gradient pseudo-elements permanently overlaid the top and
            bottom 1.25rem of the nav, making the first/last items look
            clipped. The content scrolls (overflow-y-auto) between the
            pinned header/footer instead. */}
        <nav aria-label="Primary">
          {mainGroups.map((props, idx) => (
            <NavGroup key={props.title || props.panel || idx} {...props} />
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        {filteredFooter.length > 0 && (
          <NavGroup title='' items={filteredFooter} />
        )}
        <NavUser user={sidebarData.user} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
