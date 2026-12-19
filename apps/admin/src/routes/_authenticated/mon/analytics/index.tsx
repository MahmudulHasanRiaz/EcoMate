import { createFileRoute } from '@tanstack/react-router'
import BusinessOverview from '@/features/business-analytics'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: BusinessOverview,
})
