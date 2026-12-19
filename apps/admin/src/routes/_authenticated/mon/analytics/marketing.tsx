import { createFileRoute } from '@tanstack/react-router'
import MarketingAnalytics from '@/features/business-analytics/marketing'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/marketing')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: MarketingAnalytics,
})
