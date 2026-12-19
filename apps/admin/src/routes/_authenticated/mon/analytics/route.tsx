import { createFileRoute } from '@tanstack/react-router'
import { AdminSectionLayout } from '@/components/layout/admin-section-layout'
import { requireFeature } from '@/lib/require-feature'

/**
 * Layout for every Analytics submenu (Business Overview, Sales, Products,
 * Customers, Marketing, Inventory, Expenses, Help, product detail).
 * The feature pages render content only; this layout guarantees the admin
 * shell — sticky top bar with the mobile menu trigger — around all of them.
 * Analytics pages carry their own `p-4 sm:p-6`, hence `flush`.
 */
export const Route = createFileRoute('/_authenticated/mon/analytics')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: () => <AdminSectionLayout flush />,
})
