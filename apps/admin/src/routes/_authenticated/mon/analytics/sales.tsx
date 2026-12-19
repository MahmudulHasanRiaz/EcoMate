import { createFileRoute } from '@tanstack/react-router'
import SalesAnalytics from '@/features/business-analytics/sales'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/sales')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: SalesAnalytics,
})
