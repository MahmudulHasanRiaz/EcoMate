import { createFileRoute } from '@tanstack/react-router'
import ProductAnalytics from '@/features/business-analytics/products'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/products/')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: ProductAnalytics,
})
