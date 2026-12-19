import { createFileRoute } from '@tanstack/react-router'
import CustomerAnalytics from '@/features/business-analytics/customers'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/customers')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: CustomerAnalytics,
})
