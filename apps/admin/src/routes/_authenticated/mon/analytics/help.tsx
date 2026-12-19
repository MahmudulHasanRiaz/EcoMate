import { createFileRoute } from '@tanstack/react-router'
import AnalyticsHelp from '@/features/business-analytics/help'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/help')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: AnalyticsHelp,
})
