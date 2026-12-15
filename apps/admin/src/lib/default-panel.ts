/**
 * Default landing panel (Boss, 2026-12-15): the Owner (superadmin) and
 * Admin roles land in the Monitoring panel by default — not Operational.
 * Every other role lands in Operational. The one exception: when the
 * tenant's plan carries none of the Monitoring panel's features, an
 * Owner/Admin lands in Operational instead of an empty Monitoring panel.
 *
 * There is no single "monitoring" licence key; the panel is the sum of
 * the feature-gated sections in its sidebar (Analytics, Activity Logs,
 * Blocking Settings, User Management, Pages/Store Locations, Product
 * Catalogs, Notifications, Settings). If the plan has any of them, the
 * panel has real content and is the default.
 */
export const MONITORING_FEATURES = [
  'admin_analytics',
  'admin_activity_logs',
  'admin_blocking',
  'admin_users',
  'admin_cms',
  'admin_product_feeds',
  'admin_notifications',
  'admin_settings',
] as const

export type DefaultPanelRoute = '/mon/overview' | '/op/overview' | '/op/packing'

/**
 * Returns the route to land on, or `null` while the decision cannot be
 * made yet (tenant profile not loaded, or an Owner/Admin whose plan
 * entitlements have not landed and whose cached list shows no
 * Monitoring feature — deciding Operational on an empty cache would
 * bounce every Owner to the wrong panel on a cold sign-in).
 */
export function defaultPanelRoute(
  role: string | null | undefined,
  features: readonly string[],
  entitlementsLoaded: boolean,
): DefaultPanelRoute | null {
  if (!role) return null
  // Packing-only staff keep their forced workspace (layout also enforces).
  if (role === 'packing_assistant') return '/op/packing'
  if (role !== 'superadmin' && role !== 'admin') return '/op/overview'
  if (
    features.includes('*') ||
    MONITORING_FEATURES.some((key) => features.includes(key))
  ) {
    return '/mon/overview'
  }
  // No Monitoring feature in the list we have. Only trust that once the
  // fresh /entitlements/me has landed; a cold cache is not proof the
  // plan lacks the panel.
  return entitlementsLoaded ? '/op/overview' : null
}
